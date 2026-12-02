const fs = require("node:fs/promises");
const path = require("node:path");

const { buildIndicatorSeries } = require("./indicators");

const {
    evaluateEntrySignal,
    evaluateExitSignal,
    getRequiredWarmupCandles, 
    calculateNetRewardRisk,
    calculateStopPrice,
} = require("./strategy");

const {
    createRiskState,
    evaluateEntryRisk,
    getRiskSnapshot,
    recordEntry,
    recordExit,
    updateEquity
} = require("./risk-manager");

const {
    calculateGasCostUsdt,
    evaluateTradeOpportunity,
    normalizeCostConfig
} = require("./cost-model");

function parseArguments(values) {
    const args = {};

    for (let index = 0; index < values.length; index++) {
        const argument = values[index];

        if (!argument.startsWith("--")) {
            continue;
        }

        const name = argument.slice(2);
        const value = values[index + 1];

        if (!value || value.startsWith("--")) {
            args[name] = true;
            continue;
        }

        args[name] = value;
        index++;
    }

    return args;
}

function sleep(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

function round(value, decimals = 6) {
    if (!Number.isFinite(value)) {
        return value;
    }

    const multiplier = Math.pow(10, decimals);
    return Math.round(value * multiplier) / multiplier;
}

function getCostConfig(config, costMultiplierOverride = null) {
    return normalizeCostConfig({
        ...config.costModel,
        costMultiplier:
            costMultiplierOverride ??
            config.costMultiplier ??
            1
    });
}

function calculateEntryExecution({
    positionUsdt,
    entryPriceUsdt,
    includeApproval,
    costConfig
}) {
    const feeRate = costConfig.poolFeePercent / 100;
    const slippageRate =
        costConfig.slippagePercentPerSwap / 100;

    const entryPoolFeeUsdt =
        positionUsdt *
        feeRate *
        costConfig.costMultiplier;

    const entrySlippageUsdt =
        positionUsdt *
        slippageRate *
        costConfig.costMultiplier;

    const effectiveEntryUsdt =
        positionUsdt -
        entryPoolFeeUsdt -
        entrySlippageUsdt;

    if (effectiveEntryUsdt <= 0) {
        throw new Error(
            "Entry costs consume the entire position."
        );
    }

    const purchasedBnb =
        effectiveEntryUsdt / entryPriceUsdt;

    const entryGasUsdt = calculateGasCostUsdt({
        gasUnits: costConfig.swapGasUnits,
        gasPriceGwei: costConfig.gasPriceGwei,
        bnbPriceUsdt: entryPriceUsdt,
        costMultiplier: costConfig.costMultiplier
    });

    const approvalGasUsdt = includeApproval
        ? calculateGasCostUsdt({
            gasUnits: costConfig.approvalGasUnits,
            gasPriceGwei: costConfig.gasPriceGwei,
            bnbPriceUsdt: entryPriceUsdt,
            costMultiplier: costConfig.costMultiplier
        })
        : 0;

    return {
        positionUsdt,
        entryPriceUsdt,
        purchasedBnb,
        entryPoolFeeUsdt,
        entrySlippageUsdt,
        effectiveEntryUsdt,
        entryGasUsdt,
        approvalGasUsdt,
        totalEntryGasUsdt:
            entryGasUsdt +
            approvalGasUsdt
    };
}

function calculateExitExecution({
    position,
    exitPriceUsdt,
    costConfig
}) {
    const feeRate = costConfig.poolFeePercent / 100;
    const slippageRate =
        costConfig.slippagePercentPerSwap / 100;

    const grossExitValueUsdt =
        position.purchasedBnb *
        exitPriceUsdt;

    const exitPoolFeeUsdt =
        grossExitValueUsdt *
        feeRate *
        costConfig.costMultiplier;

    const exitSlippageUsdt =
        grossExitValueUsdt *
        slippageRate *
        costConfig.costMultiplier;

    const exitGasUsdt = calculateGasCostUsdt({
        gasUnits: costConfig.swapGasUnits,
        gasPriceGwei: costConfig.gasPriceGwei,
        bnbPriceUsdt: exitPriceUsdt,
        costMultiplier: costConfig.costMultiplier
    });

    const netExitValueUsdt =
        grossExitValueUsdt -
        exitPoolFeeUsdt -
        exitSlippageUsdt -
        exitGasUsdt;

    return {
        exitPriceUsdt,
        grossExitValueUsdt,
        exitPoolFeeUsdt,
        exitSlippageUsdt,
        exitGasUsdt,
        netExitValueUsdt
    };
}

function calculateAccountEquity({
    account,
    markPriceUsdt,
    costConfig
}) {
    if (!account.position) {
        return account.usdtBalance;
    }

    const liquidation =
        calculateExitExecution({
            position: account.position,
            exitPriceUsdt: markPriceUsdt,
            costConfig
        });

    return (
        account.usdtBalance +
        liquidation.netExitValueUsdt
    );
}

function countReasons(reasonCounts, reasons) {
    for (const reason of reasons) {
        reasonCounts[reason] =
            (reasonCounts[reason] ?? 0) + 1;
    }
}

function closePosition({
    account,
    riskState,
    exitPriceUsdt,
    exitTime,
    exitIndex,
    exitReason,
    heldMinutes,
    costConfig,
    config,
    trades,
    events
}) {
    const position = account.position;

    if (!position) {
        throw new Error(
            "Cannot close a position because none is open."
        );
    }

    const exit = calculateExitExecution({
        position,
        exitPriceUsdt,
        costConfig
    });

    account.usdtBalance +=
        exit.netExitValueUsdt;

    const realizedPnlUsdt =
        exit.netExitValueUsdt -
        position.positionUsdt -
        position.entryGasUsdt -
        position.approvalGasUsdt;

    const totalPoolFeesUsdt =
        position.entryPoolFeeUsdt +
        exit.exitPoolFeeUsdt;

    const totalSlippageUsdt =
        position.entrySlippageUsdt +
        exit.exitSlippageUsdt;

    const totalGasUsdt =
        position.entryGasUsdt +
        position.approvalGasUsdt +
        exit.exitGasUsdt;

    const totalCostsUsdt =
        totalPoolFeesUsdt +
        totalSlippageUsdt +
        totalGasUsdt;

    const trade = {
        tradeNumber: trades.length + 1,
        signalTime:
            new Date(
                position.signalTime
            ).toISOString(),
        entryTime:
            new Date(
                position.entryTime
            ).toISOString(),
        exitTime:
            new Date(
                exitTime
            ).toISOString(),
        entryIndex: position.entryIndex,
        exitIndex,
        entryPriceUsdt:
            position.entryPriceUsdt,
        exitPriceUsdt,
        targetPriceUsdt:
            position.targetPriceUsdt,
        positionUsdt:
            position.positionUsdt,
        purchasedBnb:
            position.purchasedBnb,
        heldMinutes,
        exitReason,
        priceChangePercent:
            (
                (
                    exitPriceUsdt -
                    position.entryPriceUsdt
                ) /
                position.entryPriceUsdt
            ) *
            100,
        entryPoolFeeUsdt:
            position.entryPoolFeeUsdt,
        exitPoolFeeUsdt:
            exit.exitPoolFeeUsdt,
        totalPoolFeesUsdt,
        entrySlippageUsdt:
            position.entrySlippageUsdt,
        exitSlippageUsdt:
            exit.exitSlippageUsdt,
        totalSlippageUsdt,
        entryGasUsdt:
            position.entryGasUsdt,
        approvalGasUsdt:
            position.approvalGasUsdt,
        exitGasUsdt:
            exit.exitGasUsdt,
        totalGasUsdt,
        totalCostsUsdt,
        grossExitValueUsdt:
            exit.grossExitValueUsdt,
        netExitValueUsdt:
            exit.netExitValueUsdt,
        realizedPnlUsdt,
        returnPercent:
            (
                realizedPnlUsdt /
                position.positionUsdt
            ) *
            100,
        balanceAfterTradeUsdt:
            account.usdtBalance,
        entryIndicators:
            position.entryIndicators
    };

    trades.push(trade);

    recordExit({
        state: riskState,
        timestamp: exitTime,
        realizedPnlUsdt,
        equityUsdt: account.usdtBalance,
        config
    });

    events.push({
        type: "EXIT",
        timestamp:
            new Date(exitTime).toISOString(),
        tradeNumber: trade.tradeNumber,
        reason: exitReason,
        realizedPnlUsdt,
        balanceUsdt:
            account.usdtBalance
    });

    account.position = null;

    return trade;
}

function determineGrade({
    netProfitUsdt,
    netReturnPercent,
    closedTrades,
    profitFactorNumeric,
    maximumDrawdownPercent,
    config
}) {
    if (closedTrades === 0) {
        return "INCONCLUSIVE";
    }

    if (
        netProfitUsdt <= 0 ||
        maximumDrawdownPercent >
        config.maximumDrawdownPercent
    ) {
        return "FAILED";
    }

    if (closedTrades < 30) {
        return "INCONCLUSIVE";
    }

    if (profitFactorNumeric < 1.25) {
        return "FAILED";
    }

    if (netReturnPercent >= 15.76) {
        return "STRONG";
    }

    if (netReturnPercent >= 9.27) {
        return "TARGET_MET";
    }

    return "PASSED";
}

function summarizeBacktest({
    account,
    riskState,
    candles,
    trades,
    skipReasonCounts,
    cancelledEntries,
    startingUsdt,
    config,
    costMultiplier
}) {
    const winningTrades =
        trades.filter(
            trade =>
                trade.realizedPnlUsdt > 0
        );

    const losingTrades =
        trades.filter(
            trade =>
                trade.realizedPnlUsdt < 0
        );

    const breakEvenTrades =
        trades.length -
        winningTrades.length -
        losingTrades.length;

    const grossProfitUsdt =
        winningTrades.reduce(
            (total, trade) =>
                total +
                trade.realizedPnlUsdt,
            0
        );

    const grossLossUsdt =
        Math.abs(
            losingTrades.reduce(
                (total, trade) =>
                    total +
                    trade.realizedPnlUsdt,
                0
            )
        );

    const profitFactorNumeric =
        grossLossUsdt > 0
            ? grossProfitUsdt /
            grossLossUsdt
            : grossProfitUsdt > 0
                ? Infinity
                : 0;

    const endingUsdt =
        account.usdtBalance;

    const netProfitUsdt =
        endingUsdt -
        startingUsdt;

    const netReturnPercent =
        (netProfitUsdt /
            startingUsdt) *
        100;

    const totalPoolFeesUsdt =
        trades.reduce(
            (total, trade) =>
                total +
                trade.totalPoolFeesUsdt,
            0
        );

    const totalSlippageUsdt =
        trades.reduce(
            (total, trade) =>
                total +
                trade.totalSlippageUsdt,
            0
        );

    const totalGasUsdt =
        trades.reduce(
            (total, trade) =>
                total +
                trade.totalGasUsdt,
            0
        );

    const totalCostsUsdt =
        trades.reduce(
            (total, trade) =>
                total +
                trade.totalCostsUsdt,
            0
        );

    const averageWinUsdt =
        winningTrades.length > 0
            ? grossProfitUsdt /
            winningTrades.length
            : 0;

    const averageLossUsdt =
        losingTrades.length > 0
            ? grossLossUsdt /
            losingTrades.length
            : 0;

    const averageHoldMinutes =
        trades.length > 0
            ? trades.reduce(
                (total, trade) =>
                    total +
                    trade.heldMinutes,
                0
            ) / trades.length
            : 0;

    const firstPrice =
        candles[0].close;

    const lastPrice =
        candles[
            candles.length - 1
        ].close;

    const marketReturnPercent =
        (
            (lastPrice - firstPrice) /
            firstPrice
        ) *
        100;

    const rawBuyAndHoldEndingUsdt =
        startingUsdt *
        (lastPrice / firstPrice);

    const exitReasonCounts = {};

    for (const trade of trades) {
        exitReasonCounts[trade.exitReason] =
            (
                exitReasonCounts[
                trade.exitReason
                ] ??
                0
            ) + 1;
    }

    const grade = determineGrade({
        netProfitUsdt,
        netReturnPercent,
        closedTrades: trades.length,
        profitFactorNumeric,
        maximumDrawdownPercent:
            riskState
                .maximumObservedDrawdownPercent,
        config
    });

    return {
        grade,
        costMultiplier,
        startingUsdt:
            round(startingUsdt),
        endingUsdt:
            round(endingUsdt),
        netProfitUsdt:
            round(netProfitUsdt),
        netReturnPercent:
            round(netReturnPercent),
        closedTrades: trades.length,
        winningTrades:
            winningTrades.length,
        losingTrades:
            losingTrades.length,
        breakEvenTrades,
        winRatePercent:
            trades.length > 0
                ? round(
                    (
                        winningTrades.length /
                        trades.length
                    ) *
                    100
                )
                : 0,
        grossProfitUsdt:
            round(grossProfitUsdt),
        grossLossUsdt:
            round(grossLossUsdt),
        profitFactor:
            Number.isFinite(
                profitFactorNumeric
            )
                ? round(
                    profitFactorNumeric
                )
                : "Infinity",
        averageWinUsdt:
            round(averageWinUsdt),
        averageLossUsdt:
            round(averageLossUsdt),
        averageHoldMinutes:
            round(averageHoldMinutes),
        totalPoolFeesUsdt:
            round(totalPoolFeesUsdt),
        totalSlippageUsdt:
            round(totalSlippageUsdt),
        totalGasUsdt:
            round(totalGasUsdt),
        totalCostsUsdt:
            round(totalCostsUsdt),
        maximumDrawdownPercent:
            round(
                riskState
                    .maximumObservedDrawdownPercent
            ),
        cancelledEntries,
        marketReturnPercent:
            round(marketReturnPercent),
        rawBuyAndHoldEndingUsdt:
            round(
                rawBuyAndHoldEndingUsdt
            ),
        exitReasonCounts,
        skipReasonCounts,
        finalRiskState:
            getRiskSnapshot(riskState)
    };
}

async function runBacktest({
    candles,
    config,
    mode = "fast",
    delayMilliseconds = 0,
    costMultiplier = null
}) {
    const costConfig =
        getCostConfig(
            config,
            costMultiplier
        );

    const indicatorSeries =
        buildIndicatorSeries(candles);

    const warmupCandles =
        getRequiredWarmupCandles(
            indicatorSeries.config
        );

    const account = {
        usdtBalance:
            config.startingUsdt,
        position: null,
        pendingEntry: null,
        approvalPaid: false, 
        proposedPositionUsdt:
            decision.proposedPositionUsdt,
        stopLossPercent:
            decision.stopLossPercent,
        indicators:
            decision.indicators
    };

    const riskState =
        createRiskState(config);

    const trades = [];
    const events = [];
    const skipReasonCounts = {};

    let cancelledEntries = 0;
    let exitedThisCandle = false;

    for (
        let index = warmupCandles;
        index < candles.length;
        index++
    ) {
        const candle = candles[index];
        exitedThisCandle = false;

        if (
            account.pendingEntry &&
            !account.position
        ) {
            const pending =
                account.pendingEntry;

            const includeApproval =
                !account.approvalPaid;

            const positionUsdt =
                Math.min(
                    pending.proposedPositionUsdt,
                    account.usdtBalance,
                    account.usdtBalance *
                    config
                        .maximumPositionPercent
                );

            const projectedCost =
                evaluateTradeOpportunity({
                    positionUsdt,
                    entryPriceUsdt:
                        candle.open,
                    projectedExitPriceUsdt:
                        pending.targetPriceUsdt,
                    minimumNetProfitUsdt:
                        config
                            .minimumNetProfitUsdt,
                    minimumProfitToCostRatio:
                        config
                            .minimumProfitToCostRatio,
                    includeApproval,
                    costConfig
                });

            const projectedRewardRisk =
                calculateNetRewardRisk({
                    positionUsdt,
                    entryPriceUsdt:
                        candle.open,
                    targetPriceUsdt:
                        pending.targetPriceUsdt,
                    stopLossPercent:
                        pending.stopLossPercent,
                    includeApproval,
                    costConfig
                });

            const riskEvaluation =
                evaluateEntryRisk({
                    state: riskState,
                    timestamp:
                        candle.openTime,
                    equityUsdt:
                        account.usdtBalance,
                    availableUsdt:
                        account.usdtBalance,
                    proposedPositionUsdt:
                        positionUsdt,
                    hasOpenPosition: false,
                    config
                });

            const pendingReasons = [];

            const projectedMovementAtExecution =
                (
                    (
                        pending.targetPriceUsdt -
                        candle.open
                    ) /
                    candle.open
                ) *
                100;

            if (
                projectedRewardRisk.ratio <
                config.minimumNetRewardRiskRatio
            ) {
                pendingReasons.push(
                    "PROJECTED_NET_REWARD_RISK_TOO_LOW"
                );
            }
            if (
                projectedMovementAtExecution <
                config.minimumProjectedMovementPercent
            ) {
                pendingReasons.push(
                    "PROJECTED_MOVEMENT_SHRANK_BELOW_MINIMUM"
                );
            }
            if (
                pending.targetPriceUsdt <=
                candle.open
            ) {
                pendingReasons.push(
                    "TARGET_NOT_ABOVE_EXECUTION_PRICE"
                );
            }

            if (!projectedCost.accepted) {
                pendingReasons.push(
                    ...projectedCost
                        .rejectionReasons
                );
            }

            if (!riskEvaluation.allowed) {
                pendingReasons.push(
                    ...riskEvaluation
                        .rejectionReasons
                );
            }

            if (pendingReasons.length > 0) {
                cancelledEntries++;
                countReasons(
                    skipReasonCounts,
                    pendingReasons
                );

                events.push({
                    type: "ENTRY_CANCELLED",
                    timestamp:
                        new Date(
                            candle.openTime
                        ).toISOString(),
                    reasons: [
                        ...new Set(
                            pendingReasons
                        )
                    ]
                });
            } else {
                const entry =
                    calculateEntryExecution({
                        positionUsdt,
                        entryPriceUsdt:
                            candle.open,
                        includeApproval,
                        costConfig
                    });

                const requiredBalance =
                    positionUsdt +
                    entry.totalEntryGasUsdt;

                if (
                    requiredBalance >
                    account.usdtBalance
                ) {
                    cancelledEntries++;
                    countReasons(
                        skipReasonCounts,
                        [
                            "INSUFFICIENT_BALANCE_AFTER_GAS"
                        ]
                    );
                } else {
                    account.usdtBalance -=
                        requiredBalance;

                    account.position = {
                        signalTime:
                            pending.signalTime,
                        entryTime:
                            candle.openTime,
                        entryIndex:
                            index,
                        entryPriceUsdt:
                            candle.open,
                        targetPriceUsdt:
                            pending.targetPriceUsdt,
                        stopLossPercent:
                            pending.stopLossPercent,
                        stopPriceUsdt:
                            calculateStopPrice(
                                candle.open,
                                pending.stopLossPercent
                            ),
                        positionUsdt,
                        purchasedBnb:
                            entry.purchasedBnb,
                        effectiveEntryUsdt:
                            entry.effectiveEntryUsdt,
                        entryPoolFeeUsdt:
                            entry.entryPoolFeeUsdt,
                        entrySlippageUsdt:
                            entry.entrySlippageUsdt,
                        entryGasUsdt:
                            entry.entryGasUsdt,
                        approvalGasUsdt:
                            entry.approvalGasUsdt,
                        highestPriceUsdt:
                            candle.open,
                        entryIndicators:
                            pending.indicators
                    };

                    account.approvalPaid = true;

                    recordEntry(
                        riskState,
                        candle.openTime,
                        config
                    );

                    events.push({
                        type: "ENTRY",
                        timestamp:
                            new Date(
                                candle.openTime
                            ).toISOString(),
                        entryPriceUsdt:
                            candle.open,
                        targetPriceUsdt:
                            pending
                                .targetPriceUsdt,
                        positionUsdt,
                        includeApproval
                    });
                }
            }

            account.pendingEntry = null;
        }

        if (account.position) {
            const exitDecision =
                evaluateExitSignal({
                    position:
                        account.position,
                    candle,
                    index,
                    indicatorSeries,
                    config
                });

            if (
                exitDecision.action ===
                "EXIT"
            ) {
                closePosition({
                    account,
                    riskState,
                    exitPriceUsdt:
                        exitDecision
                            .exitPriceUsdt,
                    exitTime:
                        candle.closeTime,
                    exitIndex: index,
                    exitReason:
                        exitDecision.reason,
                    heldMinutes:
                        exitDecision.heldMinutes,
                    costConfig,
                    config,
                    trades,
                    events
                });

                exitedThisCandle = true;
            } else {
                account.position
                    .highestPriceUsdt =
                    exitDecision
                        .highestPriceUsdt;

                const equityUsdt =
                    calculateAccountEquity({
                        account,
                        markPriceUsdt:
                            candle.close,
                        costConfig
                    });

                updateEquity(
                    riskState,
                    equityUsdt,
                    config
                );

                if (
                    riskState.permanentStop
                ) {
                    closePosition({
                        account,
                        riskState,
                        exitPriceUsdt:
                            candle.close,
                        exitTime:
                            candle.closeTime,
                        exitIndex: index,
                        exitReason:
                            "MAXIMUM_DRAWDOWN_STOP",
                        heldMinutes:
                            (
                                candle.closeTime -
                                account.position
                                    .entryTime
                            ) /
                            60_000,
                        costConfig,
                        config,
                        trades,
                        events
                    });

                    exitedThisCandle = true;
                }
            }
        } else {
            updateEquity(
                riskState,
                account.usdtBalance,
                config
            );
        }

        if (
            !account.position &&
            !account.pendingEntry &&
            !exitedThisCandle &&
            index < candles.length - 1
        ) {
            const decision =
                evaluateEntrySignal({
                    candles,
                    indicatorSeries,
                    index,
                    riskState,
                    equityUsdt:
                        account.usdtBalance,
                    availableUsdt:
                        account.usdtBalance,
                    hasOpenPosition: false,
                    approvalRequired:
                        !account.approvalPaid,
                    config: {
                        ...config,
                        costMultiplier:
                            costConfig
                                .costMultiplier
                    }
                });

            if (
                decision.action ===
                "ENTER"
            ) {
                account.pendingEntry = {
                    signalTime:
                        candle.closeTime,
                    signalIndex:
                        index,
                    signalPriceUsdt:
                        candle.close,
                    targetPriceUsdt:
                        decision.projectedExitPriceUsdt,
                    proposedPositionUsdt:
                        decision.proposedPositionUsdt,
                    stopLossPercent:
                        decision.stopLossPercent,
                    indicators:
                        decision.indicators
                };

                events.push({
                    type: "ENTRY_SIGNAL",
                    timestamp:
                        new Date(
                            candle.closeTime
                        ).toISOString(),
                    signalPriceUsdt:
                        candle.close,
                    targetPriceUsdt:
                        decision
                            .projectedExitPriceUsdt,
                    proposedPositionUsdt:
                        decision
                            .proposedPositionUsdt
                });
            } else {
                countReasons(
                    skipReasonCounts,
                    decision.reasons
                );
            }
        }

        if (
            mode === "visual" &&
            delayMilliseconds > 0
        ) {
            await sleep(delayMilliseconds);
        }
    }

    if (account.position) {
        const lastIndex =
            candles.length - 1;

        const lastCandle =
            candles[lastIndex];

        closePosition({
            account,
            riskState,
            exitPriceUsdt:
                lastCandle.close,
            exitTime:
                lastCandle.closeTime,
            exitIndex:
                lastIndex,
            exitReason:
                "END_OF_DATA",
            heldMinutes:
                (
                    lastCandle.closeTime -
                    account.position.entryTime
                ) /
                60_000,
            costConfig,
            config,
            trades,
            events
        });
    }

    if (account.pendingEntry) {
        cancelledEntries++;

        events.push({
            type: "ENTRY_CANCELLED",
            timestamp:
                new Date(
                    candles[
                        candles.length - 1
                    ].closeTime
                ).toISOString(),
            reasons: [
                "END_OF_DATA"
            ]
        });

        account.pendingEntry = null;
    }

    const summary = summarizeBacktest({
        account,
        riskState,
        candles,
        trades,
        skipReasonCounts,
        cancelledEntries,
        startingUsdt:
            config.startingUsdt,
        config,
        costMultiplier:
            costConfig.costMultiplier
    });

    return {
        summary,
        trades,
        events
    };
}

function printSummary(summary) {
    console.log("");
    console.log("Backtest Result");
    console.log("===============");
    console.log(
        `Grade: ${summary.grade}`
    );
    console.log(
        `Cost multiplier: ${summary.costMultiplier}`
    );
    console.log(
        `Starting value: ${summary.startingUsdt} USDT`
    );
    console.log(
        `Ending value: ${summary.endingUsdt} USDT`
    );
    console.log(
        `Net profit: ${summary.netProfitUsdt} USDT`
    );
    console.log(
        `Net return: ${summary.netReturnPercent}%`
    );
    console.log(
        `Closed trades: ${summary.closedTrades}`
    );
    console.log(
        `Wins / losses: ${summary.winningTrades} / ${summary.losingTrades}`
    );
    console.log(
        `Win rate: ${summary.winRatePercent}%`
    );
    console.log(
        `Profit factor: ${summary.profitFactor}`
    );
    console.log(
        `Maximum drawdown: ${summary.maximumDrawdownPercent}%`
    );
    console.log(
        `Total costs: ${summary.totalCostsUsdt} USDT`
    );
    console.log(
        `Average hold: ${summary.averageHoldMinutes} minutes`
    );
    console.log(
        `Cancelled entries: ${summary.cancelledEntries}`
    );
    console.log(
        `Raw BNB market return: ${summary.marketReturnPercent}%`
    );
    console.log(
        `Raw buy-and-hold ending value: ${summary.rawBuyAndHoldEndingUsdt} USDT`
    );
}

async function main() {
    const args =
        parseArguments(
            process.argv.slice(2)
        );

    if (!args.data || !args.config) {
        throw new Error(
            "Usage: node src/backtest.js --data data/dataset.json --config configs/baseline.json --mode fast"
        );
    }

    const dataPath =
        path.resolve(
            process.cwd(),
            args.data
        );

    const configPath =
        path.resolve(
            process.cwd(),
            args.config
        );

    const dataset = JSON.parse(
        await fs.readFile(
            dataPath,
            "utf8"
        )
    );

    const config = JSON.parse(
        await fs.readFile(
            configPath,
            "utf8"
        )
    );

    const mode =
        args.mode === "visual"
            ? "visual"
            : "fast";

    const delayMilliseconds =
        mode === "visual"
            ? Number(
                args.delay ?? 100
            )
            : 0;

    const costMultiplier =
        args["cost-multiplier"]
            ? Number(
                args[
                "cost-multiplier"
                ]
            )
            : null;

    console.log("");
    console.log("Running backtest...");
    console.log(
        `Candles: ${dataset.candles.length}`
    );
    console.log(`Mode: ${mode}`);

    const result =
        await runBacktest({
            candles:
                dataset.candles,
            config,
            mode,
            delayMilliseconds,
            costMultiplier
        });

    printSummary(result.summary);

    const timestamp =
        new Date()
            .toISOString()
            .replace(
                /[:.]/g,
                "-"
            );

    const outputPath =
        args.output
            ? path.resolve(
                process.cwd(),
                args.output
            )
            : path.resolve(
                process.cwd(),
                "results",
                `backtest-${timestamp}.json`
            );

    const outputDocument = {
        generatedAt:
            new Date().toISOString(),
        dataset: dataset.metadata,
        configuration: {
            ...config,
            effectiveCostMultiplier:
                result
                    .summary
                    .costMultiplier
        },
        summary:
            result.summary,
        trades:
            result.trades,
        events:
            result.events
    };

    await fs.mkdir(
        path.dirname(outputPath),
        {
            recursive: true
        }
    );

    await fs.writeFile(
        outputPath,
        JSON.stringify(
            outputDocument,
            null,
            2
        ),
        "utf8"
    );

    console.log("");
    console.log(
        `Full result saved to: ${outputPath}`
    );
}

if (require.main === module) {
    main().catch(error => {
        console.error("");
        console.error(
            `Backtest failed: ${error.message}`
        );

        process.exitCode = 1;
    });
}

module.exports = {
    calculateAccountEquity,
    calculateEntryExecution,
    calculateExitExecution,
    closePosition,
    determineGrade,
    getCostConfig,
    parseArguments,
    runBacktest,
    summarizeBacktest
};
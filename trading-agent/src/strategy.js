const fs = require("node:fs/promises");
const path = require("node:path");

const {
    buildIndicatorSeries,
    getIndicatorSnapshot
} = require("./indicators");

const {
    calculateRequiredTarget,
    evaluateTradeOpportunity, 
    simulateRoundTrip,
} = require("./cost-model");

const {
    createRiskState,
    evaluateEntryRisk, 
} = require("./risk-manager");

const DEFAULT_STRATEGY_CONFIG = {
    rsiEntryMaximum: 38,
    minimumPullbackPercent: 0.35,
    maximumBollingerPosition: 0.25,
    minimumAtrPercent: 0.08,
    minimumOneHourReturnPercent: -2,
    minimumLongSmaSlopePercent: -0.25,
    maximumRisingStreak: 2,
    stopLossPercent: 1.5,
    trailingActivationPercent: 0.75,
    trailingStopPercent: 0.5,
    maximumHoldMinutes: 180,
    minimumHoldMinutes: 15,
    strongDowntrendSlopePercent: -0.5, 
    targetSafetyBufferPercent: 0.1,
    minimumProjectedMovementPercent: 1.5, 
    minimumNetRewardRiskRatio: 1.5,
    dynamicStopLoss: {
        enabled: false,
        atrMultiplier: 5,
        minimumPercent: 0.2,
        maximumPercent: 0.35
    }
};

function normalizeStrategyConfig(suppliedConfig = {}) {

    const dynamicStopLoss = {
        ...DEFAULT_STRATEGY_CONFIG.dynamicStopLoss,
        ...(suppliedConfig.dynamicStopLoss ?? {})
    };

    const config = {
        ...DEFAULT_STRATEGY_CONFIG,
        ...suppliedConfig,
        dynamicStopLoss
    };

    const requiredNumbers = [
        "rsiEntryMaximum",
        "minimumPullbackPercent",
        "maximumBollingerPosition",
        "minimumAtrPercent",
        "minimumOneHourReturnPercent",
        "minimumLongSmaSlopePercent",
        "maximumRisingStreak",
        "stopLossPercent",
        "trailingActivationPercent",
        "trailingStopPercent",
        "maximumHoldMinutes",
        "minimumHoldMinutes",
        "strongDowntrendSlopePercent",
        "targetSafetyBufferPercent",
        "minimumProjectedMovementPercent",
        "minimumNetRewardRiskRatio",
    ];

    if (config.minimumProjectedMovementPercent <= 0) {
        throw new Error(
            "minimumProjectedMovementPercent must be greater than zero."
        );
    }

    if (config.targetSafetyBufferPercent < 0) {
        throw new Error(
            "targetSafetyBufferPercent cannot be negative."
        );
    }

    for (const name of requiredNumbers) {
        if (!Number.isFinite(config[name])) {
            throw new Error(`${name} must be a finite number.`);
        }
    }

    if (config.rsiEntryMaximum <= 0 || config.rsiEntryMaximum >= 100) {
        throw new Error("rsiEntryMaximum must be between 0 and 100.");
    }

    if (config.maximumBollingerPosition < 0 || config.maximumBollingerPosition > 1) {
        throw new Error("maximumBollingerPosition must be between 0 and 1.");
    }

    if (config.stopLossPercent <= 0) {
        throw new Error("stopLossPercent must be greater than zero.");
    }

    if (config.maximumHoldMinutes <= 0) {
        throw new Error("maximumHoldMinutes must be greater than zero.");
    }

    if (config.minimumNetRewardRiskRatio < 0) {
        throw new Error(
            "minimumNetRewardRiskRatio cannot be negative."
        );
    }

    if (typeof config.dynamicStopLoss.enabled !== "boolean") {
        throw new Error(
            "dynamicStopLoss.enabled must be a boolean."
        );
    }

    const dynamicValues = [
        "atrMultiplier",
        "minimumPercent",
        "maximumPercent"
    ];

    for (const name of dynamicValues) {
        const value = config.dynamicStopLoss[name];

        if (!Number.isFinite(value) || value <= 0) {
            throw new Error(
                `dynamicStopLoss.${name} must be greater than zero.`
            );
        }
    }

    if (
        config.dynamicStopLoss.minimumPercent >
        config.dynamicStopLoss.maximumPercent
    ) {
        throw new Error(
            "dynamicStopLoss.minimumPercent cannot exceed maximumPercent."
        );
    }

    return config;
}

function getRequiredWarmupCandles(indicatorConfig = {}) {
    const longSmaPeriod =
        indicatorConfig.longSmaPeriod ?? 50;

    const slopeLookback =
        indicatorConfig.longSmaSlope1hLookback ?? 12;

    return longSmaPeriod + slopeLookback;
}

function createSkipDecision(reasons, index, candle, indicators = null) {
    return {
        action: "SKIP",
        index,
        timestamp: candle.openTime,
        signalPriceUsdt: candle.close,
        reasons: [...new Set(reasons)],
        indicators
    };
}

function evaluateTechnicalEntry({
    candle,
    indicators,
    strategyConfig
}) {
    const reasons = [];

    if (!Number.isFinite(indicators.rsi)) {
        reasons.push("RSI_UNAVAILABLE");
    } else if (indicators.rsi > strategyConfig.rsiEntryMaximum) {
        reasons.push("RSI_TOO_HIGH");
    }

    if (!Number.isFinite(indicators.bollingerPosition)) {
        reasons.push("BOLLINGER_POSITION_UNAVAILABLE");
    } else if (
        indicators.bollingerPosition >
        strategyConfig.maximumBollingerPosition
    ) {
        reasons.push("PRICE_NOT_NEAR_LOWER_BAND");
    }

    if (!Number.isFinite(indicators.pullbackFromHighPercent)) {
        reasons.push("PULLBACK_UNAVAILABLE");
    } else if (
        indicators.pullbackFromHighPercent <
        strategyConfig.minimumPullbackPercent
    ) {
        reasons.push("PULLBACK_TOO_SMALL");
    }

    if (!indicators.bullishReversal) {
        reasons.push("BULLISH_REVERSAL_NOT_CONFIRMED");
    }

    if (
        indicators.risingStreak >
        strategyConfig.maximumRisingStreak
    ) {
        reasons.push("PRICE_ALREADY_RISING_TOO_LONG");
    }

    if (!Number.isFinite(indicators.atrPercent)) {
        reasons.push("ATR_UNAVAILABLE");
    } else if (
        indicators.atrPercent <
        strategyConfig.minimumAtrPercent
    ) {
        reasons.push("VOLATILITY_TOO_LOW");
    }

    if (!Number.isFinite(indicators.return1h)) {
        reasons.push("ONE_HOUR_RETURN_UNAVAILABLE");
    } else if (
        indicators.return1h <
        strategyConfig.minimumOneHourReturnPercent
    ) {
        reasons.push("ONE_HOUR_DECLINE_TOO_STRONG");
    }

    if (!Number.isFinite(indicators.longSmaSlope1h)) {
        reasons.push("LONG_TREND_UNAVAILABLE");
    } else if (
        indicators.longSmaSlope1h <
        strategyConfig.minimumLongSmaSlopePercent
    ) {
        reasons.push("LONG_TREND_TOO_BEARISH");
    }

    if (
        !indicators.bollinger ||
        !Number.isFinite(indicators.bollinger.middle)
    ) {
        reasons.push("MEAN_REVERSION_TARGET_UNAVAILABLE");
    } else if (indicators.bollinger.middle <= candle.close) {
        reasons.push("MEAN_REVERSION_TARGET_NOT_ABOVE_PRICE");
    }

    return {
        passed: reasons.length === 0,
        reasons
    };
}

function evaluateEntrySignal({
    candles,
    indicatorSeries,
    index,
    riskState,
    equityUsdt,
    availableUsdt,
    hasOpenPosition,
    approvalRequired,
    config
}) {
    const candle = candles[index];
    const strategyConfig = normalizeStrategyConfig(config);
    const indicators = getIndicatorSnapshot(indicatorSeries, index);

    const technicalEvaluation = evaluateTechnicalEntry({
        candle,
        indicators,
        strategyConfig
    });

    if (!technicalEvaluation.passed) {
        return createSkipDecision(
            technicalEvaluation.reasons,
            index,
            candle,
            indicators
        );
    }

    const proposedPositionUsdt = Math.min(
        availableUsdt,
        equityUsdt * config.maximumPositionPercent
    );

    if (proposedPositionUsdt <= 0) {
        return createSkipDecision(
            ["NO_AVAILABLE_POSITION_VALUE"],
            index,
            candle,
            indicators
        );
    }

    const costConfig = {
        ...config.costModel,
        costMultiplier: config.costMultiplier
    };

    const requiredTarget = calculateRequiredTarget({
        positionUsdt: proposedPositionUsdt,
        entryPriceUsdt: candle.close,
        minimumNetProfitUsdt: config.minimumNetProfitUsdt,
        minimumProfitToCostRatio: config.minimumProfitToCostRatio,
        includeApproval: approvalRequired,
        costConfig
    });

    const bufferedRequiredTarget =
        requiredTarget.requiredExitPriceUsdt *
        (
            1 +
            strategyConfig.targetSafetyBufferPercent /
            100
        );

    const movementRequiredTarget =
        candle.close *
        (
            1 +
            strategyConfig.minimumProjectedMovementPercent /
            100
        );

    const projectedExitPriceUsdt = Math.max(
        indicators.bollinger.middle,
        bufferedRequiredTarget,
        movementRequiredTarget
    );

    const maximumSupportedTarget =
        indicators.bollinger.upper;

    if (
        !Number.isFinite(maximumSupportedTarget) ||
        projectedExitPriceUsdt >
        maximumSupportedTarget
    ) {
        return createSkipDecision(
            ["REQUIRED_TARGET_OUTSIDE_BOLLINGER_RANGE"],
            index,
            candle,
            indicators
        );
    }

    const costEvaluation = evaluateTradeOpportunity({
        positionUsdt: proposedPositionUsdt,
        entryPriceUsdt: candle.close,
        projectedExitPriceUsdt,
        minimumNetProfitUsdt: config.minimumNetProfitUsdt,
        minimumProfitToCostRatio: config.minimumProfitToCostRatio,
        includeApproval: approvalRequired,
        costConfig
    });

    if (!costEvaluation.accepted) {
        return createSkipDecision(
            costEvaluation.rejectionReasons,
            index,
            candle,
            indicators
        );
    }

    const stopLossPercent =
        calculateEntryStopLossPercent(
            indicators.atrPercent,
            strategyConfig
        );

    const rewardRiskEvaluation =
        calculateNetRewardRisk({
            positionUsdt: proposedPositionUsdt,
            entryPriceUsdt: candle.close,
            targetPriceUsdt:
                projectedExitPriceUsdt,
            stopLossPercent,
            includeApproval:
                approvalRequired,
            costConfig
        });

    if (
        rewardRiskEvaluation.ratio <
        strategyConfig.minimumNetRewardRiskRatio
    ) {
        return createSkipDecision(
            [
                "PROJECTED_NET_REWARD_RISK_TOO_LOW"
            ],
            index,
            candle,
            indicators
        );
    }

    const riskEvaluation = evaluateEntryRisk({
        state: riskState,
        timestamp: candle.closeTime,
        equityUsdt,
        availableUsdt,
        proposedPositionUsdt,
        hasOpenPosition,
        config
    });

    if (!riskEvaluation.allowed) {
        return createSkipDecision(
            riskEvaluation.rejectionReasons,
            index,
            candle,
            indicators
        );
    }

    return {
        action: "ENTER",
        index,
        timestamp: candle.closeTime,
        signalPriceUsdt: candle.close,
        projectedExitPriceUsdt,
        requiredTargetPriceUsdt: requiredTarget.requiredExitPriceUsdt,
        proposedPositionUsdt,
        reasons: ["QUALIFIED_MEAN_REVERSION_ENTRY"],
        indicators,
        costEvaluation,
        riskEvaluation, 
        stopLossPercent,
        stopPriceUsdt:
            rewardRiskEvaluation.stopPriceUsdt,
        rewardRiskEvaluation,
    };
}

function calculateStopPrice(entryPriceUsdt, stopLossPercent) {
    return entryPriceUsdt * (1 - (stopLossPercent / 100));
}

function calculateEntryStopLossPercent(
    atrPercent,
    suppliedConfig
) {
    const config =
        normalizeStrategyConfig(suppliedConfig);

    if (!config.dynamicStopLoss.enabled) {
        return config.stopLossPercent;
    }

    if (!Number.isFinite(atrPercent) || atrPercent <= 0) {
        throw new Error(
            "ATR percent is required for a dynamic stop."
        );
    }

    const calculatedPercent =
        atrPercent *
        config.dynamicStopLoss.atrMultiplier;

    return Math.min(
        config.dynamicStopLoss.maximumPercent,
        Math.max(
            config.dynamicStopLoss.minimumPercent,
            calculatedPercent
        )
    );
}

function calculateNetRewardRisk({
    positionUsdt,
    entryPriceUsdt,
    targetPriceUsdt,
    stopLossPercent,
    includeApproval,
    costConfig
}) {
    const stopPriceUsdt =
        calculateStopPrice(
            entryPriceUsdt,
            stopLossPercent
        );

    const targetSimulation =
        simulateRoundTrip({
            positionUsdt,
            entryPriceUsdt,
            exitPriceUsdt: targetPriceUsdt,
            includeApproval,
            costConfig
        });

    const stopSimulation =
        simulateRoundTrip({
            positionUsdt,
            entryPriceUsdt,
            exitPriceUsdt: stopPriceUsdt,
            includeApproval,
            costConfig
        });

    const netRewardUsdt =
        Math.max(
            0,
            targetSimulation.netProfitUsdt
        );

    const netRiskUsdt =
        Math.max(
            0,
            -stopSimulation.netProfitUsdt
        );

    return {
        stopLossPercent,
        stopPriceUsdt,
        netRewardUsdt,
        netRiskUsdt,
        ratio:
            netRiskUsdt > 0
                ? netRewardUsdt / netRiskUsdt
                : Infinity
    };
}

function calculateTrailingStopPrice(highestPriceUsdt, trailingStopPercent) {
    return highestPriceUsdt * (1 - (trailingStopPercent / 100));
}

function getConservativeTriggeredPrice(candle, triggerPrice) {
    if (candle.open < triggerPrice) {
        return candle.open;
    }

    return triggerPrice;
}

function evaluateExitSignal({
    position,
    candle,
    index,
    indicatorSeries,
    config
}) {
    const strategyConfig = normalizeStrategyConfig(config);
    const indicators = getIndicatorSnapshot(indicatorSeries, index);

    const heldMilliseconds =
        candle.closeTime - position.entryTime;

    const heldMinutes =
        heldMilliseconds / 60_000;

    const stopPrice =
        Number.isFinite(position.stopPriceUsdt)
            ? position.stopPriceUsdt
            : calculateStopPrice(
                position.entryPriceUsdt,
                strategyConfig.stopLossPercent
            );

    const highestPriceBeforeCandle =
        position.highestPriceUsdt ??
        position.entryPriceUsdt;

    const trailingActivationPrice =
        position.entryPriceUsdt *
        (
            1 +
            (
                strategyConfig.trailingActivationPercent /
                100
            )
        );

    const trailingIsActive =
        highestPriceBeforeCandle >=
        trailingActivationPrice;

    const trailingStopPrice =
        trailingIsActive
            ? calculateTrailingStopPrice(
                highestPriceBeforeCandle,
                strategyConfig.trailingStopPercent
            )
            : null;

    /*
     * Stop conditions are evaluated before profit targets.
     * If both were reached in the same five-minute candle,
     * this produces the conservative backtest result.
     */
    if (candle.low <= stopPrice) {
        return {
            action: "EXIT",
            reason: "HARD_STOP_LOSS",
            index,
            timestamp: candle.closeTime,
            exitPriceUsdt:
                getConservativeTriggeredPrice(
                    candle,
                    stopPrice
                ),
            heldMinutes,
            indicators,
            highestPriceUsdt:
                highestPriceBeforeCandle
        };
    }

    if (
        trailingIsActive &&
        candle.low <= trailingStopPrice
    ) {
        return {
            action: "EXIT",
            reason: "TRAILING_STOP",
            index,
            timestamp: candle.closeTime,
            exitPriceUsdt:
                getConservativeTriggeredPrice(
                    candle,
                    trailingStopPrice
                ),
            heldMinutes,
            indicators,
            highestPriceUsdt:
                highestPriceBeforeCandle
        };
    }

    if (candle.high >= position.targetPriceUsdt) {
        return {
            action: "EXIT",
            reason: "MEAN_REVERSION_TARGET",
            index,
            timestamp: candle.closeTime,
            exitPriceUsdt:
                position.targetPriceUsdt,
            heldMinutes,
            indicators,
            highestPriceUsdt:
                Math.max(
                    highestPriceBeforeCandle,
                    position.targetPriceUsdt
                )
        };
    }

    if (heldMinutes >= strategyConfig.maximumHoldMinutes) {
        return {
            action: "EXIT",
            reason: "MAXIMUM_HOLD_TIME",
            index,
            timestamp: candle.closeTime,
            exitPriceUsdt: candle.close,
            heldMinutes,
            indicators,
            highestPriceUsdt:
                Math.max(
                    highestPriceBeforeCandle,
                    candle.high
                )
        };
    }

    const strongDowntrend =
        heldMinutes >=
        strategyConfig.minimumHoldMinutes &&
        Number.isFinite(indicators.longSma) &&
        Number.isFinite(indicators.longSmaSlope1h) &&
        candle.close < indicators.longSma &&
        indicators.longSmaSlope1h <=
        strategyConfig.strongDowntrendSlopePercent;

    if (strongDowntrend) {
        return {
            action: "EXIT",
            reason: "STRONG_DOWNTREND",
            index,
            timestamp: candle.closeTime,
            exitPriceUsdt: candle.close,
            heldMinutes,
            indicators,
            highestPriceUsdt:
                Math.max(
                    highestPriceBeforeCandle,
                    candle.high
                )
        };
    }

    return {
        action: "HOLD",
        reason: "POSITION_REMAINS_VALID",
        index,
        timestamp: candle.closeTime,
        heldMinutes,
        indicators,
        highestPriceUsdt:
            Math.max(
                highestPriceBeforeCandle,
                candle.high
            ),
        unrealizedPriceChangePercent:
            (
                (candle.close - position.entryPriceUsdt) /
                position.entryPriceUsdt
            ) *
            100
    };
}

function countReasons(reasonCounts, reasons) {
    for (const reason of reasons) {
        reasonCounts[reason] =
            (reasonCounts[reason] ?? 0) + 1;
    }
}

async function main() {
    const dataArgument = process.argv[2];
    const configArgument = process.argv[3];

    if (!dataArgument || !configArgument) {
        throw new Error(
            "Usage: node src/strategy.js data/dataset.json configs/baseline.json"
        );
    }

    const dataPath = path.resolve(process.cwd(), dataArgument);
    const configPath = path.resolve(process.cwd(), configArgument);

    const dataset = JSON.parse(
        await fs.readFile(dataPath, "utf8")
    );

    const config = JSON.parse(
        await fs.readFile(configPath, "utf8")
    );

    const candles = dataset.candles;
    const indicatorSeries =
        buildIndicatorSeries(candles);

    const riskState =
        createRiskState(config);

    const warmupCandles =
        getRequiredWarmupCandles(
            indicatorSeries.config
        );

    const reasonCounts = {};
    const qualifyingSignals = [];

    for (
        let index = warmupCandles;
        index < candles.length;
        index++
    ) {
        const decision = evaluateEntrySignal({
            candles,
            indicatorSeries,
            index,
            riskState,
            equityUsdt: config.startingUsdt,
            availableUsdt: config.startingUsdt,
            hasOpenPosition: false,
            approvalRequired: true,
            config
        });

        if (decision.action === "ENTER") {
            qualifyingSignals.push({
                timestamp:
                    new Date(
                        candles[index].closeTime
                    ).toISOString(),
                signalPriceUsdt:
                    decision.signalPriceUsdt,
                projectedExitPriceUsdt:
                    decision.projectedExitPriceUsdt,
                projectedNetProfitUsdt:
                    decision.costEvaluation
                        .simulation
                        .netProfitUsdt,
                profitToCostRatio:
                    decision.costEvaluation
                        .simulation
                        .profitToCostRatio,
                rsi:
                    decision.indicators.rsi,
                bollingerPosition:
                    decision.indicators
                        .bollingerPosition,
                pullbackPercent:
                    decision.indicators
                        .pullbackFromHighPercent
            });
        } else {
            countReasons(
                reasonCounts,
                decision.reasons
            );
        }
    }

    const sortedReasons =
        Object.entries(reasonCounts)
            .sort(
                (left, right) =>
                    right[1] - left[1]
            )
            .slice(0, 15);

    console.log("");
    console.log("Strategy Signal Scan");
    console.log("====================");
    console.log(`Candles: ${candles.length}`);
    console.log(`Warmup candles: ${warmupCandles}`);
    console.log(
        `Qualifying entry signals: ${qualifyingSignals.length}`
    );

    console.log("");
    console.log("First qualifying signals:");
    console.log(
        JSON.stringify(
            qualifyingSignals.slice(0, 10),
            null,
            2
        )
    );

    console.log("");
    console.log("Most common rejection reasons:");
    console.log(
        JSON.stringify(
            Object.fromEntries(sortedReasons),
            null,
            2
        )
    );
}

if (require.main === module) {
    main().catch(error => {
        console.error("");
        console.error(
            `Strategy evaluation failed: ${error.message}`
        );

        process.exitCode = 1;
    });
}

module.exports = {
    DEFAULT_STRATEGY_CONFIG,
    calculateStopPrice,
    calculateTrailingStopPrice,
    createSkipDecision,
    evaluateEntrySignal,
    evaluateExitSignal,
    evaluateTechnicalEntry,
    getConservativeTriggeredPrice,
    getRequiredWarmupCandles,
    normalizeStrategyConfig, 
    calculateEntryStopLossPercent,
    calculateNetRewardRisk,
};
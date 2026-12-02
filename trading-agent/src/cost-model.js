const fs = require("node:fs/promises");
const path = require("node:path");

const DEFAULT_COST_CONFIG = {
    poolFeePercent: 0.25,
    slippagePercentPerSwap: 0.05,
    gasPriceGwei: 0.05,
    swapGasUnits: 250000,
    approvalGasUnits: 65000,
    costMultiplier: 1
};

function requirePositiveNumber(value, name) {
    if (!Number.isFinite(value) || value <= 0) {
        throw new Error(`${name} must be greater than zero.`);
    }
}

function requireNonNegativeNumber(value, name) {
    if (!Number.isFinite(value) || value < 0) {
        throw new Error(`${name} cannot be negative.`);
    }
}

function percentToRate(percent) {
    requireNonNegativeNumber(percent, "percent");
    return percent / 100;
}

function normalizeCostConfig(suppliedConfig = {}) {
    const config = {
        ...DEFAULT_COST_CONFIG,
        ...suppliedConfig
    };

    requireNonNegativeNumber(
        config.poolFeePercent,
        "poolFeePercent"
    );

    requireNonNegativeNumber(
        config.slippagePercentPerSwap,
        "slippagePercentPerSwap"
    );

    requireNonNegativeNumber(
        config.gasPriceGwei,
        "gasPriceGwei"
    );

    requireNonNegativeNumber(
        config.swapGasUnits,
        "swapGasUnits"
    );

    requireNonNegativeNumber(
        config.approvalGasUnits,
        "approvalGasUnits"
    );

    requirePositiveNumber(
        config.costMultiplier,
        "costMultiplier"
    );

    return config;
}

function calculateGasCostUsdt({
    gasUnits,
    gasPriceGwei,
    bnbPriceUsdt,
    costMultiplier = 1
}) {
    requireNonNegativeNumber(gasUnits, "gasUnits");
    requireNonNegativeNumber(gasPriceGwei, "gasPriceGwei");
    requirePositiveNumber(bnbPriceUsdt, "bnbPriceUsdt");
    requirePositiveNumber(costMultiplier, "costMultiplier");

    const gasPriceBnb = gasPriceGwei * 1e-9;

    return gasUnits *
        gasPriceBnb *
        bnbPriceUsdt *
        costMultiplier;
}

function simulateRoundTrip({
    positionUsdt,
    entryPriceUsdt,
    exitPriceUsdt,
    includeApproval = false,
    costConfig = {}
}) {
    requirePositiveNumber(positionUsdt, "positionUsdt");
    requirePositiveNumber(entryPriceUsdt, "entryPriceUsdt");
    requirePositiveNumber(exitPriceUsdt, "exitPriceUsdt");

    const config = normalizeCostConfig(costConfig);
    const feeRate = percentToRate(config.poolFeePercent);
    const slippageRate = percentToRate(
        config.slippagePercentPerSwap
    );

    const entryPoolFeeUsdt =
        positionUsdt *
        feeRate *
        config.costMultiplier;

    const entrySlippageUsdt =
        positionUsdt *
        slippageRate *
        config.costMultiplier;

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

    const grossExitValueUsdt =
        purchasedBnb * exitPriceUsdt;

    const exitPoolFeeUsdt =
        grossExitValueUsdt *
        feeRate *
        config.costMultiplier;

    const exitSlippageUsdt =
        grossExitValueUsdt *
        slippageRate *
        config.costMultiplier;

    const netExitValueBeforeGasUsdt =
        grossExitValueUsdt -
        exitPoolFeeUsdt -
        exitSlippageUsdt;

    const entryGasUsdt = calculateGasCostUsdt({
        gasUnits: config.swapGasUnits,
        gasPriceGwei: config.gasPriceGwei,
        bnbPriceUsdt: entryPriceUsdt,
        costMultiplier: config.costMultiplier
    });

    const exitGasUsdt = calculateGasCostUsdt({
        gasUnits: config.swapGasUnits,
        gasPriceGwei: config.gasPriceGwei,
        bnbPriceUsdt: exitPriceUsdt,
        costMultiplier: config.costMultiplier
    });

    const approvalGasUsdt = includeApproval
        ? calculateGasCostUsdt({
            gasUnits: config.approvalGasUnits,
            gasPriceGwei: config.gasPriceGwei,
            bnbPriceUsdt: entryPriceUsdt,
            costMultiplier: config.costMultiplier
        })
        : 0;

    const totalPoolFeesUsdt =
        entryPoolFeeUsdt +
        exitPoolFeeUsdt;

    const totalSlippageUsdt =
        entrySlippageUsdt +
        exitSlippageUsdt;

    const totalGasUsdt =
        entryGasUsdt +
        exitGasUsdt +
        approvalGasUsdt;

    const totalCostsUsdt =
        totalPoolFeesUsdt +
        totalSlippageUsdt +
        totalGasUsdt;

    const netExitValueAfterGasUsdt =
        netExitValueBeforeGasUsdt -
        totalGasUsdt;

    const netProfitUsdt =
        netExitValueAfterGasUsdt -
        positionUsdt;

    const netReturnPercent =
        (netProfitUsdt / positionUsdt) * 100;

    const grossMarketProfitUsdt =
        grossExitValueUsdt -
        effectiveEntryUsdt;

    const profitToCostRatio =
        totalCostsUsdt > 0
            ? Math.max(0, grossMarketProfitUsdt) /
            totalCostsUsdt
            : Infinity;

    return {
        positionUsdt,
        entryPriceUsdt,
        exitPriceUsdt,
        priceChangePercent:
            ((exitPriceUsdt - entryPriceUsdt) /
                entryPriceUsdt) *
            100,
        purchasedBnb,
        effectiveEntryUsdt,
        grossExitValueUsdt,
        netExitValueBeforeGasUsdt,
        netExitValueAfterGasUsdt,
        grossMarketProfitUsdt,
        entryPoolFeeUsdt,
        exitPoolFeeUsdt,
        totalPoolFeesUsdt,
        entrySlippageUsdt,
        exitSlippageUsdt,
        totalSlippageUsdt,
        entryGasUsdt,
        exitGasUsdt,
        approvalGasUsdt,
        totalGasUsdt,
        totalCostsUsdt,
        netProfitUsdt,
        netReturnPercent,
        profitToCostRatio,
        includeApproval,
        costConfig: config
    };
}

function evaluateTradeOpportunity({
    positionUsdt,
    entryPriceUsdt,
    projectedExitPriceUsdt,
    minimumNetProfitUsdt,
    minimumProfitToCostRatio,
    includeApproval = false,
    costConfig = {}
}) {
    requireNonNegativeNumber(
        minimumNetProfitUsdt,
        "minimumNetProfitUsdt"
    );

    requireNonNegativeNumber(
        minimumProfitToCostRatio,
        "minimumProfitToCostRatio"
    );

    const simulation = simulateRoundTrip({
        positionUsdt,
        entryPriceUsdt,
        exitPriceUsdt: projectedExitPriceUsdt,
        includeApproval,
        costConfig
    });

    const rejectionReasons = [];

    if (
        simulation.netProfitUsdt <
        minimumNetProfitUsdt
    ) {
        rejectionReasons.push(
            "PROJECTED_NET_PROFIT_TOO_LOW"
        );
    }

    if (
        simulation.profitToCostRatio <
        minimumProfitToCostRatio
    ) {
        rejectionReasons.push(
            "PROJECTED_PROFIT_TO_COST_RATIO_TOO_LOW"
        );
    }

    return {
        accepted: rejectionReasons.length === 0,
        rejectionReasons,
        simulation
    };
}

function calculateBreakEvenExitPrice({
    positionUsdt,
    entryPriceUsdt,
    includeApproval = false,
    costConfig = {}
}) {
    let lowPrice = entryPriceUsdt;
    let highPrice = entryPriceUsdt * 2;

    for (let iteration = 0; iteration < 100; iteration++) {
        const middlePrice =
            (lowPrice + highPrice) / 2;

        const result = simulateRoundTrip({
            positionUsdt,
            entryPriceUsdt,
            exitPriceUsdt: middlePrice,
            includeApproval,
            costConfig
        });

        if (result.netProfitUsdt >= 0) {
            highPrice = middlePrice;
        } else {
            lowPrice = middlePrice;
        }
    }

    return {
        exitPriceUsdt: highPrice,
        requiredPriceIncreasePercent:
            ((highPrice - entryPriceUsdt) /
                entryPriceUsdt) *
            100
    };
}

function calculateRequiredTarget({
    positionUsdt,
    entryPriceUsdt,
    minimumNetProfitUsdt,
    minimumProfitToCostRatio,
    includeApproval = false,
    costConfig = {}
}) {
    let lowPrice = entryPriceUsdt;
    let highPrice = entryPriceUsdt * 2;

    for (let iteration = 0; iteration < 100; iteration++) {
        const middlePrice =
            (lowPrice + highPrice) / 2;

        const evaluation =
            evaluateTradeOpportunity({
                positionUsdt,
                entryPriceUsdt,
                projectedExitPriceUsdt: middlePrice,
                minimumNetProfitUsdt,
                minimumProfitToCostRatio,
                includeApproval,
                costConfig
            });

        if (evaluation.accepted) {
            highPrice = middlePrice;
        } else {
            lowPrice = middlePrice;
        }
    }

    const evaluation =
        evaluateTradeOpportunity({
            positionUsdt,
            entryPriceUsdt,
            projectedExitPriceUsdt: highPrice,
            minimumNetProfitUsdt,
            minimumProfitToCostRatio,
            includeApproval,
            costConfig
        });

    return {
        requiredExitPriceUsdt: highPrice,
        requiredPriceIncreasePercent:
            ((highPrice - entryPriceUsdt) /
                entryPriceUsdt) *
            100,
        evaluation
    };
}

function roundMoney(value) {
    return Math.round(value * 1_000_000) /
        1_000_000;
}

function createSummary(result) {
    return {
        accepted: result.accepted,
        rejectionReasons: result.rejectionReasons,
        positionUsdt:
            roundMoney(result.simulation.positionUsdt),
        priceChangePercent:
            roundMoney(
                result.simulation.priceChangePercent
            ),
        totalPoolFeesUsdt:
            roundMoney(
                result.simulation.totalPoolFeesUsdt
            ),
        totalSlippageUsdt:
            roundMoney(
                result.simulation.totalSlippageUsdt
            ),
        totalGasUsdt:
            roundMoney(
                result.simulation.totalGasUsdt
            ),
        totalCostsUsdt:
            roundMoney(
                result.simulation.totalCostsUsdt
            ),
        netProfitUsdt:
            roundMoney(
                result.simulation.netProfitUsdt
            ),
        netReturnPercent:
            roundMoney(
                result.simulation.netReturnPercent
            ),
        profitToCostRatio:
            roundMoney(
                result.simulation.profitToCostRatio
            )
    };
}

async function main() {
    const dataArgument = process.argv[2];
    const configArgument = process.argv[3];

    if (!dataArgument || !configArgument) {
        throw new Error(
            "Usage: node src/cost-model.js data/dataset.json configs/baseline.json"
        );
    }

    const dataPath = path.resolve(
        process.cwd(),
        dataArgument
    );

    const configPath = path.resolve(
        process.cwd(),
        configArgument
    );

    const dataset = JSON.parse(
        await fs.readFile(dataPath, "utf8")
    );

    const baseline = JSON.parse(
        await fs.readFile(configPath, "utf8")
    );

    const lastCandle =
        dataset.candles[
        dataset.candles.length - 1
        ];

    const positionUsdt =
        baseline.startingUsdt *
        baseline.maximumPositionPercent;

    const entryPriceUsdt =
        lastCandle.close;

    const projectedExitPriceUsdt =
        entryPriceUsdt * 1.01;

    const regularEvaluation =
        evaluateTradeOpportunity({
            positionUsdt,
            entryPriceUsdt,
            projectedExitPriceUsdt,
            minimumNetProfitUsdt:
                baseline.minimumNetProfitUsdt,
            minimumProfitToCostRatio:
                baseline.minimumProfitToCostRatio,
            includeApproval: true,
            costConfig: {
                ...baseline.costModel,
                costMultiplier:
                    baseline.costMultiplier
            }
        });

    const stressedEvaluation =
        evaluateTradeOpportunity({
            positionUsdt,
            entryPriceUsdt,
            projectedExitPriceUsdt,
            minimumNetProfitUsdt:
                baseline.minimumNetProfitUsdt,
            minimumProfitToCostRatio:
                baseline.minimumProfitToCostRatio,
            includeApproval: true,
            costConfig: {
                ...baseline.costModel,
                costMultiplier: 1.5
            }
        });

    const breakEven =
        calculateBreakEvenExitPrice({
            positionUsdt,
            entryPriceUsdt,
            includeApproval: true,
            costConfig: {
                ...baseline.costModel,
                costMultiplier:
                    baseline.costMultiplier
            }
        });

    const requiredTarget =
        calculateRequiredTarget({
            positionUsdt,
            entryPriceUsdt,
            minimumNetProfitUsdt:
                baseline.minimumNetProfitUsdt,
            minimumProfitToCostRatio:
                baseline.minimumProfitToCostRatio,
            includeApproval: true,
            costConfig: {
                ...baseline.costModel,
                costMultiplier:
                    baseline.costMultiplier
            }
        });

    console.log("");
    console.log("Cost Model Test");
    console.log("===============");
    console.log(
        `Entry BNB price: ${entryPriceUsdt}`
    );
    console.log(
        `Projected exit BNB price: ${projectedExitPriceUsdt}`
    );
    console.log(
        `Position: ${positionUsdt} USDT`
    );

    console.log("");
    console.log("Normal costs:");
    console.log(
        JSON.stringify(
            createSummary(regularEvaluation),
            null,
            2
        )
    );

    console.log("");
    console.log("Costs multiplied by 1.5:");
    console.log(
        JSON.stringify(
            createSummary(stressedEvaluation),
            null,
            2
        )
    );

    console.log("");
    console.log(
        `Break-even movement: ${roundMoney(breakEven.requiredPriceIncreasePercent)}%`
    );

    console.log(
        `Required movement for strategy acceptance: ${roundMoney(requiredTarget.requiredPriceIncreasePercent)}%`
    );
}

if (require.main === module) {
    main().catch(error => {
        console.error("");
        console.error(
            `Cost model failed: ${error.message}`
        );

        process.exitCode = 1;
    });
}

module.exports = {
    DEFAULT_COST_CONFIG,
    calculateBreakEvenExitPrice,
    calculateGasCostUsdt,
    calculateRequiredTarget,
    createSummary,
    evaluateTradeOpportunity,
    normalizeCostConfig,
    percentToRate,
    simulateRoundTrip
};
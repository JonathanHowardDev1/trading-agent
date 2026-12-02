const fs = require("node:fs/promises");
const path = require("node:path");

const DEFAULT_RISK_CONFIG = {
    startingUsdt: 50,
    maximumPositionPercent: 0.5,
    maximumTradesPerDay: 8,
    cooldownMinutes: 15,
    maximumDailyLossPercent: 3,
    maximumDrawdownPercent: 8,
    maximumConsecutiveLosses: 4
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

function normalizeRiskConfig(suppliedConfig = {}) {
    const config = {
        ...DEFAULT_RISK_CONFIG,
        ...suppliedConfig
    };

    requirePositiveNumber(config.startingUsdt, "startingUsdt");
    requirePositiveNumber(
        config.maximumPositionPercent,
        "maximumPositionPercent"
    );
    requirePositiveNumber(
        config.maximumTradesPerDay,
        "maximumTradesPerDay"
    );
    requireNonNegativeNumber(
        config.cooldownMinutes,
        "cooldownMinutes"
    );
    requirePositiveNumber(
        config.maximumDailyLossPercent,
        "maximumDailyLossPercent"
    );
    requirePositiveNumber(
        config.maximumDrawdownPercent,
        "maximumDrawdownPercent"
    );
    requirePositiveNumber(
        config.maximumConsecutiveLosses,
        "maximumConsecutiveLosses"
    );

    if (config.maximumPositionPercent > 1) {
        throw new Error(
            "maximumPositionPercent cannot exceed 1."
        );
    }

    return config;
}

function getUtcDay(timestamp) {
    if (!Number.isFinite(timestamp)) {
        throw new Error("timestamp must be a valid number.");
    }

    return new Date(timestamp)
        .toISOString()
        .slice(0, 10);
}

function createRiskState(config = {}) {
    const normalizedConfig =
        normalizeRiskConfig(config);

    return {
        currentDay: null,
        tradesToday: 0,
        dailyRealizedPnlUsdt: 0,
        consecutiveLosses: 0,
        lastExitTime: null,
        currentEquityUsdt:
            normalizedConfig.startingUsdt,
        peakEquityUsdt:
            normalizedConfig.startingUsdt,
        currentDrawdownPercent: 0,
        maximumObservedDrawdownPercent: 0,
        dailyPaused: false,
        permanentStop: false,
        pauseReason: null,
        manualPause: false,
        manualPauseReason: null
    };
}

function rollToCurrentDay(state, timestamp) {
    const day = getUtcDay(timestamp);

    if (state.currentDay === day) {
        return state;
    }

    state.currentDay = day;
    state.tradesToday = 0;
    state.dailyRealizedPnlUsdt = 0;
    state.consecutiveLosses = 0;
    state.dailyPaused = false;

    if (!state.permanentStop && !state.manualPause) {
        state.pauseReason = null;
    }

    return state;
}

function updateEquity(
    state,
    equityUsdt,
    suppliedConfig = {}
) {
    const config =
        normalizeRiskConfig(suppliedConfig);

    requireNonNegativeNumber(
        equityUsdt,
        "equityUsdt"
    );

    state.currentEquityUsdt = equityUsdt;

    if (equityUsdt > state.peakEquityUsdt) {
        state.peakEquityUsdt = equityUsdt;
    }

    if (state.peakEquityUsdt > 0) {
        state.currentDrawdownPercent =
            ((state.peakEquityUsdt - equityUsdt) /
                state.peakEquityUsdt) *
            100;
    } else {
        state.currentDrawdownPercent = 0;
    }

    state.maximumObservedDrawdownPercent =
        Math.max(
            state.maximumObservedDrawdownPercent,
            state.currentDrawdownPercent
        );

    if (
        state.currentDrawdownPercent >=
        config.maximumDrawdownPercent
    ) {
        state.permanentStop = true;
        state.pauseReason =
            "MAXIMUM_DRAWDOWN_REACHED";
    }

    return state;
}

function getRiskLimits(
    state,
    availableUsdt,
    suppliedConfig = {}
) {
    const config =
        normalizeRiskConfig(suppliedConfig);

    const maximumPositionUsdt =
        Math.min(
            availableUsdt,
            state.currentEquityUsdt *
            config.maximumPositionPercent
        );

    const maximumDailyLossUsdt =
        config.startingUsdt *
        (config.maximumDailyLossPercent / 100);

    return {
        maximumPositionUsdt,
        maximumDailyLossUsdt,
        maximumDrawdownPercent:
            config.maximumDrawdownPercent,
        remainingTradesToday:
            Math.max(
                0,
                config.maximumTradesPerDay -
                state.tradesToday
            )
    };
}

function evaluateEntryRisk({
    state,
    timestamp,
    equityUsdt,
    availableUsdt,
    proposedPositionUsdt,
    hasOpenPosition,
    config = {}
}) {
    const normalizedConfig =
        normalizeRiskConfig(config);

    rollToCurrentDay(state, timestamp);
    updateEquity(
        state,
        equityUsdt,
        normalizedConfig
    );

    requireNonNegativeNumber(
        availableUsdt,
        "availableUsdt"
    );

    requirePositiveNumber(
        proposedPositionUsdt,
        "proposedPositionUsdt"
    );

    const limits = getRiskLimits(
        state,
        availableUsdt,
        normalizedConfig
    );

    const rejectionReasons = [];

    if (state.manualPause) {
        rejectionReasons.push(
            "MANUALLY_PAUSED"
        );
    }

    if (state.permanentStop) {
        rejectionReasons.push(
            state.pauseReason ||
            "PERMANENT_RISK_STOP"
        );
    }

    if (state.dailyPaused) {
        rejectionReasons.push(
            state.pauseReason ||
            "DAILY_RISK_PAUSE"
        );
    }

    if (hasOpenPosition) {
        rejectionReasons.push(
            "POSITION_ALREADY_OPEN"
        );
    }

    if (
        state.tradesToday >=
        normalizedConfig.maximumTradesPerDay
    ) {
        rejectionReasons.push(
            "MAXIMUM_DAILY_TRADES_REACHED"
        );
    }

    if (
        state.consecutiveLosses >=
        normalizedConfig.maximumConsecutiveLosses
    ) {
        rejectionReasons.push(
            "MAXIMUM_CONSECUTIVE_LOSSES_REACHED"
        );
    }

    if (
        proposedPositionUsdt >
        availableUsdt
    ) {
        rejectionReasons.push(
            "INSUFFICIENT_AVAILABLE_USDT"
        );
    }

    if (
        proposedPositionUsdt >
        limits.maximumPositionUsdt
    ) {
        rejectionReasons.push(
            "POSITION_EXCEEDS_RISK_LIMIT"
        );
    }

    if (
        state.dailyRealizedPnlUsdt <=
        -limits.maximumDailyLossUsdt
    ) {
        state.dailyPaused = true;
        state.pauseReason =
            "MAXIMUM_DAILY_LOSS_REACHED";

        rejectionReasons.push(
            "MAXIMUM_DAILY_LOSS_REACHED"
        );
    }

    if (
        Number.isFinite(state.lastExitTime) &&
        normalizedConfig.cooldownMinutes > 0
    ) {
        const cooldownMilliseconds =
            normalizedConfig.cooldownMinutes *
            60_000;

        const nextAllowedEntryTime =
            state.lastExitTime +
            cooldownMilliseconds;

        if (timestamp < nextAllowedEntryTime) {
            rejectionReasons.push(
                "TRADE_COOLDOWN_ACTIVE"
            );
        }
    }

    return {
        allowed:
            rejectionReasons.length === 0,
        rejectionReasons: [
            ...new Set(rejectionReasons)
        ],
        limits,
        state
    };
}

function recordEntry(
    state,
    timestamp,
    suppliedConfig = {}
) {
    const config =
        normalizeRiskConfig(suppliedConfig);

    rollToCurrentDay(state, timestamp);

    if (
        state.tradesToday >=
        config.maximumTradesPerDay
    ) {
        throw new Error(
            "Cannot record entry because the daily trade limit has been reached."
        );
    }

    state.tradesToday++;

    return state;
}

function recordExit({
    state,
    timestamp,
    realizedPnlUsdt,
    equityUsdt,
    config = {}
}) {
    const normalizedConfig =
        normalizeRiskConfig(config);

    rollToCurrentDay(state, timestamp);

    if (!Number.isFinite(realizedPnlUsdt)) {
        throw new Error(
            "realizedPnlUsdt must be a valid number."
        );
    }

    state.dailyRealizedPnlUsdt +=
        realizedPnlUsdt;

    state.lastExitTime = timestamp;

    if (realizedPnlUsdt < 0) {
        state.consecutiveLosses++;
    } else {
        state.consecutiveLosses = 0;
    }

    updateEquity(
        state,
        equityUsdt,
        normalizedConfig
    );

    const maximumDailyLossUsdt =
        normalizedConfig.startingUsdt *
        (
            normalizedConfig
                .maximumDailyLossPercent /
            100
        );

    if (
        state.dailyRealizedPnlUsdt <=
        -maximumDailyLossUsdt
    ) {
        state.dailyPaused = true;
        state.pauseReason =
            "MAXIMUM_DAILY_LOSS_REACHED";
    }

    if (
        state.consecutiveLosses >=
        normalizedConfig.maximumConsecutiveLosses
    ) {
        state.dailyPaused = true;
        state.pauseReason =
            "MAXIMUM_CONSECUTIVE_LOSSES_REACHED";
    }

    return state;
}

function setManualPause(
    state,
    reason = "MANUAL_PAUSE"
) {
    state.manualPause = true;
    state.manualPauseReason = reason;
    state.pauseReason = reason;

    return state;
}

function clearManualPause(state) {
    state.manualPause = false;
    state.manualPauseReason = null;

    if (
        !state.permanentStop &&
        !state.dailyPaused
    ) {
        state.pauseReason = null;
    }

    return state;
}

function getRiskSnapshot(state) {
    return {
        currentDay: state.currentDay,
        tradesToday: state.tradesToday,
        dailyRealizedPnlUsdt:
            state.dailyRealizedPnlUsdt,
        consecutiveLosses:
            state.consecutiveLosses,
        lastExitTime:
            state.lastExitTime === null
                ? null
                : new Date(
                    state.lastExitTime
                ).toISOString(),
        currentEquityUsdt:
            state.currentEquityUsdt,
        peakEquityUsdt:
            state.peakEquityUsdt,
        currentDrawdownPercent:
            state.currentDrawdownPercent,
        maximumObservedDrawdownPercent:
            state.maximumObservedDrawdownPercent,
        dailyPaused: state.dailyPaused,
        permanentStop: state.permanentStop,
        manualPause: state.manualPause,
        pauseReason: state.pauseReason
    };
}

async function main() {
    const configArgument = process.argv[2];

    if (!configArgument) {
        throw new Error(
            "Usage: node src/risk-manager.js configs/baseline.json"
        );
    }

    const configPath = path.resolve(
        process.cwd(),
        configArgument
    );

    const config = JSON.parse(
        await fs.readFile(configPath, "utf8")
    );

    const state = createRiskState(config);
    const timestamp =
        Date.parse("2026-01-01T00:00:00.000Z");

    const positionUsdt =
        config.startingUsdt *
        config.maximumPositionPercent;

    const evaluation = evaluateEntryRisk({
        state,
        timestamp,
        equityUsdt: config.startingUsdt,
        availableUsdt: config.startingUsdt,
        proposedPositionUsdt: positionUsdt,
        hasOpenPosition: false,
        config
    });

    console.log("");
    console.log("Risk Manager Test");
    console.log("=================");
    console.log(
        JSON.stringify(
            {
                entryAllowed:
                    evaluation.allowed,
                rejectionReasons:
                    evaluation.rejectionReasons,
                limits:
                    evaluation.limits,
                state:
                    getRiskSnapshot(state)
            },
            null,
            2
        )
    );
}

if (require.main === module) {
    main().catch(error => {
        console.error("");
        console.error(
            `Risk manager failed: ${error.message}`
        );

        process.exitCode = 1;
    });
}

module.exports = {
    DEFAULT_RISK_CONFIG,
    clearManualPause,
    createRiskState,
    evaluateEntryRisk,
    getRiskLimits,
    getRiskSnapshot,
    getUtcDay,
    normalizeRiskConfig,
    recordEntry,
    recordExit,
    rollToCurrentDay,
    setManualPause,
    updateEquity
};
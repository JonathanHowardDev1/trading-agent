const fs = require("node:fs/promises");
const path = require("node:path");

const DEFAULT_INDICATOR_CONFIG = {
    rsiPeriod: 14,
    bollingerPeriod: 20,
    bollingerStandardDeviations: 2,
    shortSmaPeriod: 20,
    longSmaPeriod: 50,
    emaPeriod: 20,
    atrPeriod: 14,
    recentHighPeriod: 12,
    volumePeriod: 20
};

function assertPeriod(period, name = "period") {
    if (!Number.isInteger(period) || period <= 0) {
        throw new Error(`${name} must be a positive integer.`);
    }
}

function assertNumericArray(values, name = "values") {
    if (!Array.isArray(values) || values.length === 0) {
        throw new Error(`${name} must be a non-empty array.`);
    }

    for (let index = 0; index < values.length; index++) {
        if (!Number.isFinite(values[index])) {
            throw new Error(`${name}[${index}] is not a finite number.`);
        }
    }
}

function assertCandles(candles) {
    if (!Array.isArray(candles) || candles.length === 0) {
        throw new Error("candles must be a non-empty array.");
    }

    const requiredFields = [
        "openTime",
        "open",
        "high",
        "low",
        "close",
        "volume"
    ];

    for (let index = 0; index < candles.length; index++) {
        const candle = candles[index];

        for (const field of requiredFields) {
            if (!Number.isFinite(candle?.[field])) {
                throw new Error(`candles[${index}].${field} is invalid.`);
            }
        }
    }
}

function detectCandleIntervalMinutes(candles) {
    if (candles.length < 2) {
        throw new Error("At least two candles are required to detect the interval.");
    }

    const intervalMilliseconds =
        candles[1].openTime - candles[0].openTime;

    const intervalMinutes =
        intervalMilliseconds / 60_000;

    if (
        !Number.isInteger(intervalMinutes) ||
        intervalMinutes <= 0
    ) {
        throw new Error("Unable to detect a valid candle interval.");
    }

    return intervalMinutes;
}

function calculateTimeLookback(
    targetMinutes,
    candleIntervalMinutes
) {
    const periods =
        targetMinutes / candleIntervalMinutes;

    if (!Number.isInteger(periods) || periods <= 0) {
        throw new Error(
            `${targetMinutes}-minute indicators are not supported ` +
            `with ${candleIntervalMinutes}-minute candles.`
        );
    }

    return periods;
}

function calculateSmaSeries(values, period) {
    assertNumericArray(values);
    assertPeriod(period);

    const output = new Array(values.length).fill(null);
    let sum = 0;

    for (let index = 0; index < values.length; index++) {
        sum += values[index];

        if (index >= period) {
            sum -= values[index - period];
        }

        if (index >= period - 1) {
            output[index] = sum / period;
        }
    }

    return output;
}

function calculateEmaSeries(values, period) {
    assertNumericArray(values);
    assertPeriod(period);

    const output = new Array(values.length).fill(null);

    if (values.length < period) {
        return output;
    }

    let initialSum = 0;

    for (let index = 0; index < period; index++) {
        initialSum += values[index];
    }

    const multiplier = 2 / (period + 1);
    let previousEma = initialSum / period;

    output[period - 1] = previousEma;

    for (let index = period; index < values.length; index++) {
        previousEma =
            ((values[index] - previousEma) * multiplier) +
            previousEma;

        output[index] = previousEma;
    }

    return output;
}

function calculateRsiSeries(values, period = 14) {
    assertNumericArray(values);
    assertPeriod(period);

    const output = new Array(values.length).fill(null);

    if (values.length <= period) {
        return output;
    }

    let totalGain = 0;
    let totalLoss = 0;

    for (let index = 1; index <= period; index++) {
        const change = values[index] - values[index - 1];

        if (change > 0) {
            totalGain += change;
        } else {
            totalLoss += Math.abs(change);
        }
    }

    let averageGain = totalGain / period;
    let averageLoss = totalLoss / period;

    output[period] = calculateRsiValue(
        averageGain,
        averageLoss
    );

    for (let index = period + 1; index < values.length; index++) {
        const change = values[index] - values[index - 1];
        const gain = Math.max(change, 0);
        const loss = Math.max(-change, 0);

        averageGain =
            ((averageGain * (period - 1)) + gain) /
            period;

        averageLoss =
            ((averageLoss * (period - 1)) + loss) /
            period;

        output[index] = calculateRsiValue(
            averageGain,
            averageLoss
        );
    }

    return output;
}

function calculateRsiValue(averageGain, averageLoss) {
    if (averageGain === 0 && averageLoss === 0) {
        return 50;
    }

    if (averageLoss === 0) {
        return 100;
    }

    if (averageGain === 0) {
        return 0;
    }

    const relativeStrength = averageGain / averageLoss;

    return 100 - (100 / (1 + relativeStrength));
}

function calculateBollingerSeries(
    values,
    period = 20,
    standardDeviations = 2
) {
    assertNumericArray(values);
    assertPeriod(period);

    if (
        !Number.isFinite(standardDeviations) ||
        standardDeviations <= 0
    ) {
        throw new Error(
            "standardDeviations must be greater than zero."
        );
    }

    const output = new Array(values.length).fill(null);
    let sum = 0;
    let sumOfSquares = 0;

    for (let index = 0; index < values.length; index++) {
        const value = values[index];

        sum += value;
        sumOfSquares += value * value;

        if (index >= period) {
            const removedValue = values[index - period];

            sum -= removedValue;
            sumOfSquares -= removedValue * removedValue;
        }

        if (index < period - 1) {
            continue;
        }

        const middle = sum / period;
        const variance = Math.max(
            0,
            (sumOfSquares / period) -
            (middle * middle)
        );

        const standardDeviation = Math.sqrt(variance);
        const offset =
            standardDeviation * standardDeviations;

        output[index] = {
            lower: middle - offset,
            middle,
            upper: middle + offset,
            standardDeviation
        };
    }

    return output;
}

function calculateTrueRangeSeries(candles) {
    assertCandles(candles);

    const output = new Array(candles.length).fill(null);

    for (let index = 0; index < candles.length; index++) {
        const candle = candles[index];

        if (index === 0) {
            output[index] = candle.high - candle.low;
            continue;
        }

        const previousClose = candles[index - 1].close;

        output[index] = Math.max(
            candle.high - candle.low,
            Math.abs(candle.high - previousClose),
            Math.abs(candle.low - previousClose)
        );
    }

    return output;
}

function calculateAtrSeries(candles, period = 14) {
    assertCandles(candles);
    assertPeriod(period);

    const trueRanges =
        calculateTrueRangeSeries(candles);

    const output =
        new Array(candles.length).fill(null);

    if (trueRanges.length < period) {
        return output;
    }

    let initialTotal = 0;

    for (let index = 0; index < period; index++) {
        initialTotal += trueRanges[index];
    }

    let previousAtr = initialTotal / period;

    output[period - 1] = previousAtr;

    for (let index = period; index < candles.length; index++) {
        previousAtr =
            ((previousAtr * (period - 1)) +
                trueRanges[index]) /
            period;

        output[index] = previousAtr;
    }

    return output;
}

function calculatePercentChangeSeries(values, lookbackPeriods) {
    assertNumericArray(values);
    assertPeriod(lookbackPeriods, "lookbackPeriods");

    const output = new Array(values.length).fill(null);

    for (
        let index = lookbackPeriods;
        index < values.length;
        index++
    ) {
        const previousValue =
            values[index - lookbackPeriods];

        if (previousValue === 0) {
            continue;
        }

        output[index] =
            ((values[index] - previousValue) /
                previousValue) *
            100;
    }

    return output;
}

function calculateConsecutiveDirectionSeries(candles) {
    assertCandles(candles);

    const rising = new Array(candles.length).fill(0);
    const falling = new Array(candles.length).fill(0);

    for (let index = 1; index < candles.length; index++) {
        const currentClose = candles[index].close;
        const previousClose = candles[index - 1].close;

        if (currentClose > previousClose) {
            rising[index] = rising[index - 1] + 1;
        } else if (currentClose < previousClose) {
            falling[index] = falling[index - 1] + 1;
        }
    }

    return {
        rising,
        falling
    };
}

function calculateRollingMaximumSeries(values, period) {
    assertNumericArray(values);
    assertPeriod(period);

    const output = new Array(values.length).fill(null);

    for (let index = period - 1; index < values.length; index++) {
        let maximum = -Infinity;

        for (
            let windowIndex = index - period + 1;
            windowIndex <= index;
            windowIndex++
        ) {
            maximum = Math.max(
                maximum,
                values[windowIndex]
            );
        }

        output[index] = maximum;
    }

    return output;
}

function calculateBullishReversalSeries(candles) {
    assertCandles(candles);

    const output = new Array(candles.length).fill(false);

    for (let index = 1; index < candles.length; index++) {
        const previous = candles[index - 1];
        const current = candles[index];

        const previousWasBearish =
            previous.close < previous.open;

        const currentIsBullish =
            current.close > current.open;

        const closedAbovePreviousClose =
            current.close > previous.close;

        const previousMidpoint =
            previous.low +
            ((previous.high - previous.low) / 2);

        const recoveredPreviousMidpoint =
            current.close >= previousMidpoint;

        output[index] =
            previousWasBearish &&
            currentIsBullish &&
            closedAbovePreviousClose &&
            recoveredPreviousMidpoint;
    }

    return output;
}

function calculateSlopePercentSeries(values, lookbackPeriods) {
    assertPeriod(lookbackPeriods, "lookbackPeriods");

    const output = new Array(values.length).fill(null);

    for (
        let index = lookbackPeriods;
        index < values.length;
        index++
    ) {
        const current = values[index];
        const previous = values[index - lookbackPeriods];

        if (
            !Number.isFinite(current) ||
            !Number.isFinite(previous) ||
            previous === 0
        ) {
            continue;
        }

        output[index] =
            ((current - previous) / previous) *
            100;
    }

    return output;
}

function calculateBollingerPosition(close, bands) {
    if (!bands) {
        return null;
    }

    const width = bands.upper - bands.lower;

    if (width === 0) {
        return 0.5;
    }

    return (close - bands.lower) / width;
}

function buildIndicatorSeries(candles, suppliedConfig = {}) {
    assertCandles(candles);

    const candleIntervalMinutes =
        suppliedConfig.candleIntervalMinutes ??
        detectCandleIntervalMinutes(candles);

    const config = {
        ...DEFAULT_INDICATOR_CONFIG,
        ...suppliedConfig,
        candleIntervalMinutes,
        return5mLookback:
            suppliedConfig.return5mLookback ??
            calculateTimeLookback(
                5,
                candleIntervalMinutes
            ),
        return15mLookback:
            suppliedConfig.return15mLookback ??
            calculateTimeLookback(
                15,
                candleIntervalMinutes
            ),
        return1hLookback:
            suppliedConfig.return1hLookback ??
            calculateTimeLookback(
                60,
                candleIntervalMinutes
            ),
        longSmaSlope1hLookback:
            suppliedConfig.longSmaSlope1hLookback ??
            calculateTimeLookback(
                60,
                candleIntervalMinutes
            )
    };

    const closes = candles.map(candle => candle.close);
    const highs = candles.map(candle => candle.high);
    const volumes = candles.map(candle => candle.volume);

    const shortSma = calculateSmaSeries(
        closes,
        config.shortSmaPeriod
    );

    const longSma = calculateSmaSeries(
        closes,
        config.longSmaPeriod
    );

    const ema = calculateEmaSeries(
        closes,
        config.emaPeriod
    );

    const rsi = calculateRsiSeries(
        closes,
        config.rsiPeriod
    );

    const bollinger = calculateBollingerSeries(
        closes,
        config.bollingerPeriod,
        config.bollingerStandardDeviations
    );

    const atr = calculateAtrSeries(
        candles,
        config.atrPeriod
    );

    const recentHigh = calculateRollingMaximumSeries(
        highs,
        config.recentHighPeriod
    );

    const averageVolume = calculateSmaSeries(
        volumes,
        config.volumePeriod
    );

    const directions =
        calculateConsecutiveDirectionSeries(candles);

    const bullishReversal =
        calculateBullishReversalSeries(candles);

    const return5m =
        calculatePercentChangeSeries(
            closes,
            config.return5mLookback
        );

    const return15m =
        calculatePercentChangeSeries(
            closes,
            config.return15mLookback
        );

    const return1h =
        calculatePercentChangeSeries(
            closes,
            config.return1hLookback
        );

    const longSmaSlope1h =
        calculateSlopePercentSeries(
            longSma,
            config.longSmaSlope1hLookback
        );

    const atrPercent =
        new Array(candles.length).fill(null);

    const pullbackFromHighPercent =
        new Array(candles.length).fill(null);

    const volumeRatio =
        new Array(candles.length).fill(null);

    const bollingerPosition =
        new Array(candles.length).fill(null);

    for (let index = 0; index < candles.length; index++) {
        const close = candles[index].close;

        if (Number.isFinite(atr[index]) && close > 0) {
            atrPercent[index] =
                (atr[index] / close) * 100;
        }

        if (
            Number.isFinite(recentHigh[index]) &&
            recentHigh[index] > 0
        ) {
            pullbackFromHighPercent[index] =
                ((recentHigh[index] - close) /
                    recentHigh[index]) *
                100;
        }

        if (
            Number.isFinite(averageVolume[index]) &&
            averageVolume[index] > 0
        ) {
            volumeRatio[index] =
                candles[index].volume /
                averageVolume[index];
        }

        bollingerPosition[index] =
            calculateBollingerPosition(
                close,
                bollinger[index]
            );
    }

    return {
        config,
        closes,
        shortSma,
        longSma,
        ema,
        rsi,
        bollinger,
        atr,
        atrPercent,
        return5m,
        return15m,
        return1h,
        risingStreak: directions.rising,
        fallingStreak: directions.falling,
        recentHigh,
        pullbackFromHighPercent,
        averageVolume,
        volumeRatio,
        bullishReversal,
        longSmaSlope1h,
        bollingerPosition
    };
}

function getIndicatorSnapshot(series, index) {
    if (!Number.isInteger(index) || index < 0 || index >= series.closes.length) {
        throw new Error("Indicator snapshot index is outside the available range.");
    }

    return {
        close: series.closes[index],
        shortSma: series.shortSma[index],
        longSma: series.longSma[index],
        ema: series.ema[index],
        rsi: series.rsi[index],
        bollinger: series.bollinger[index],
        bollingerPosition:
            series.bollingerPosition[index],
        atr: series.atr[index],
        atrPercent: series.atrPercent[index],
        return5m: series.return5m[index],
        return15m: series.return15m[index],
        return1h: series.return1h[index],
        risingStreak: series.risingStreak[index],
        fallingStreak: series.fallingStreak[index],
        recentHigh: series.recentHigh[index],
        pullbackFromHighPercent:
            series.pullbackFromHighPercent[index],
        averageVolume: series.averageVolume[index],
        volumeRatio: series.volumeRatio[index],
        bullishReversal:
            series.bullishReversal[index],
        longSmaSlope1h:
            series.longSmaSlope1h[index]
    };
}

async function main() {
    const dataArgument = process.argv[2];

    if (!dataArgument) {
        throw new Error(
            "Provide a dataset path. Example: node src/indicators.js data/bnbusdt-5m-2026-q1.json"
        );
    }

    const dataPath = path.resolve(
        process.cwd(),
        dataArgument
    );

    const rawJson = await fs.readFile(
        dataPath,
        "utf8"
    );

    const document = JSON.parse(rawJson);
    const candles = document.candles;

    const series =
        buildIndicatorSeries(candles);

    const lastIndex = candles.length - 1;
    const snapshot =
        getIndicatorSnapshot(
            series,
            lastIndex
        );

    console.log("");
    console.log("Latest Indicator Snapshot");
    console.log("=========================");
    console.log(
        `Candle: ${new Date(candles[lastIndex].openTime).toISOString()}`
    );
    console.log(
        JSON.stringify(snapshot, null, 2)
    );
}

if (require.main === module) {
    main().catch(error => {
        console.error("");
        console.error(
            `Indicator calculation failed: ${error.message}`
        );

        process.exitCode = 1;
    });
}

module.exports = {
    DEFAULT_INDICATOR_CONFIG,
    buildIndicatorSeries,
    calculateAtrSeries,
    calculateBollingerSeries,
    calculateBullishReversalSeries,
    calculateConsecutiveDirectionSeries,
    calculateEmaSeries,
    calculatePercentChangeSeries,
    calculateRollingMaximumSeries,
    calculateRsiSeries,
    calculateSmaSeries,
    calculateSlopePercentSeries,
    calculateTrueRangeSeries,
    getIndicatorSnapshot, 
    calculateTimeLookback,
    detectCandleIntervalMinutes,
};
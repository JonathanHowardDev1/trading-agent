const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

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

function createIssueCollector(maxExamples = 25) {
    return {
        count: 0,
        examples: [],
        add(message) {
            this.count++;

            if (this.examples.length < maxExamples) {
                this.examples.push(message);
            }
        }
    };
}

function calculateHash(candles) {
    return crypto
        .createHash("sha256")
        .update(JSON.stringify(candles))
        .digest("hex");
}

function validateNumber(value, fieldName, candleIndex, errors) {
    if (!Number.isFinite(value)) {
        errors.add(
            `Candle ${candleIndex}: ${fieldName} is not a finite number.`
        );

        return false;
    }

    return true;
}

function validateCandle(candle, index, intervalMilliseconds, errors) {
    if (!candle || typeof candle !== "object") {
        errors.add(`Candle ${index}: record is not an object.`);
        return;
    }

    const numericFields = [
        "openTime",
        "open",
        "high",
        "low",
        "close",
        "volume",
        "closeTime",
        "quoteVolume",
        "tradeCount",
        "takerBuyBaseVolume",
        "takerBuyQuoteVolume"
    ];

    let numbersAreValid = true;

    for (const field of numericFields) {
        if (!validateNumber(candle[field], field, index, errors)) {
            numbersAreValid = false;
        }
    }

    if (!numbersAreValid) {
        return;
    }

    if (!Number.isInteger(candle.openTime)) {
        errors.add(`Candle ${index}: openTime is not an integer.`);
    }

    if (!Number.isInteger(candle.closeTime)) {
        errors.add(`Candle ${index}: closeTime is not an integer.`);
    }

    if (candle.open <= 0 || candle.high <= 0 || candle.low <= 0 || candle.close <= 0) {
        errors.add(`Candle ${index}: OHLC prices must be greater than zero.`);
    }

    if (candle.high < candle.open || candle.high < candle.close || candle.high < candle.low) {
        errors.add(`Candle ${index}: high is below another OHLC value.`);
    }

    if (candle.low > candle.open || candle.low > candle.close || candle.low > candle.high) {
        errors.add(`Candle ${index}: low is above another OHLC value.`);
    }

    if (candle.volume < 0 || candle.quoteVolume < 0) {
        errors.add(`Candle ${index}: volume cannot be negative.`);
    }

    if (candle.tradeCount < 0 || !Number.isInteger(candle.tradeCount)) {
        errors.add(`Candle ${index}: tradeCount must be a non-negative integer.`);
    }

    if (candle.takerBuyBaseVolume < 0 || candle.takerBuyQuoteVolume < 0) {
        errors.add(`Candle ${index}: taker-buy volume cannot be negative.`);
    }

    const expectedCloseTime = candle.openTime + intervalMilliseconds - 1;

    if (candle.closeTime !== expectedCloseTime) {
        errors.add(
            `Candle ${index}: closeTime ${candle.closeTime} does not match expected ${expectedCloseTime}.`
        );
    }
}

function validateDataset(document) {
    const errors = createIssueCollector();
    const warnings = createIssueCollector();
    const gaps = createIssueCollector();
    const duplicates = createIssueCollector();

    if (!document || typeof document !== "object") {
        errors.add("The root JSON value must be an object.");

        return {
            isValid: false,
            errors,
            warnings,
            gaps,
            duplicates
        };
    }

    const metadata = document.metadata;
    const candles = document.candles;

    if (!metadata || typeof metadata !== "object") {
        errors.add("The dataset does not contain a metadata object.");
    }

    if (!Array.isArray(candles)) {
        errors.add("The dataset does not contain a candles array.");

        return {
            isValid: false,
            errors,
            warnings,
            gaps,
            duplicates
        };
    }

    if (candles.length === 0) {
        errors.add("The candles array is empty.");

        return {
            isValid: false,
            errors,
            warnings,
            gaps,
            duplicates
        };
    }

    const intervalMilliseconds = Number(metadata?.intervalMilliseconds);

    if (!Number.isFinite(intervalMilliseconds) || intervalMilliseconds <= 0) {
        errors.add("metadata.intervalMilliseconds is invalid.");

        return {
            isValid: false,
            errors,
            warnings,
            gaps,
            duplicates
        };
    }

    const seenOpenTimes = new Set();

    for (let index = 0; index < candles.length; index++) {
        const candle = candles[index];

        validateCandle(
            candle,
            index,
            intervalMilliseconds,
            errors
        );

        if (!Number.isFinite(candle?.openTime)) {
            continue;
        }

        if (seenOpenTimes.has(candle.openTime)) {
            duplicates.add(
                `Duplicate openTime at candle ${index}: ${new Date(candle.openTime).toISOString()}`
            );
        }

        seenOpenTimes.add(candle.openTime);

        if (index === 0) {
            continue;
        }

        const previous = candles[index - 1];

        if (!Number.isFinite(previous?.openTime)) {
            continue;
        }

        const difference = candle.openTime - previous.openTime;

        if (difference < 0) {
            errors.add(
                `Candle ${index} is out of chronological order.`
            );
        } else if (difference === 0) {
            duplicates.add(
                `Candles ${index - 1} and ${index} have the same openTime.`
            );
        } else if (difference !== intervalMilliseconds) {
            const estimatedMissing = difference > intervalMilliseconds
                ? Math.floor(difference / intervalMilliseconds) - 1
                : 0;

            gaps.add(
                `Gap before candle ${index}: ${new Date(previous.openTime).toISOString()} to ${new Date(candle.openTime).toISOString()}, estimated missing candles: ${estimatedMissing}.`
            );
        }
    }

    if (duplicates.count > 0) {
        errors.add(`Dataset contains ${duplicates.count} duplicate timestamp issue(s).`);
    }

    if (gaps.count > 0) {
        errors.add(`Dataset contains ${gaps.count} candle gap issue(s).`);
    }

    if (metadata) {
        if (metadata.candleCount !== candles.length) {
            errors.add(
                `metadata.candleCount is ${metadata.candleCount}, but the file contains ${candles.length} candles.`
            );
        }

        const calculatedHash = calculateHash(candles);

        if (metadata.candleSha256 !== calculatedHash) {
            errors.add(
                `SHA-256 mismatch. Stored: ${metadata.candleSha256}; calculated: ${calculatedHash}.`
            );
        }

        const requestedStart = Date.parse(metadata.requestedStart);
        const requestedEndExclusive = Date.parse(metadata.requestedEndExclusive);

        if (!Number.isFinite(requestedStart)) {
            errors.add("metadata.requestedStart is invalid.");
        }

        if (!Number.isFinite(requestedEndExclusive)) {
            errors.add("metadata.requestedEndExclusive is invalid.");
        }

        if (Number.isFinite(requestedStart) && candles[0].openTime !== requestedStart) {
            errors.add(
                `First candle does not match requested start. Expected ${new Date(requestedStart).toISOString()}, received ${new Date(candles[0].openTime).toISOString()}.`
            );
        }

        if (Number.isFinite(requestedEndExclusive)) {
            const expectedLastOpenTime =
                requestedEndExclusive - intervalMilliseconds;

            const actualLastOpenTime =
                candles[candles.length - 1].openTime;

            if (actualLastOpenTime !== expectedLastOpenTime) {
                errors.add(
                    `Last candle does not cover the requested range. Expected ${new Date(expectedLastOpenTime).toISOString()}, received ${new Date(actualLastOpenTime).toISOString()}.`
                );
            }

            if (Number.isFinite(requestedStart)) {
                const duration = requestedEndExclusive - requestedStart;
                const expectedCandleCount = duration / intervalMilliseconds;

                if (!Number.isInteger(expectedCandleCount)) {
                    warnings.add(
                        "The requested date range is not evenly divisible by the candle interval."
                    );
                } else if (candles.length !== expectedCandleCount) {
                    errors.add(
                        `Expected ${expectedCandleCount} candles for the requested range, but received ${candles.length}.`
                    );
                }
            }
        }

        const firstCandleIso =
            new Date(candles[0].openTime).toISOString();

        const lastCandleIso =
            new Date(candles[candles.length - 1].openTime).toISOString();

        if (metadata.actualFirstCandle !== firstCandleIso) {
            errors.add(
                `metadata.actualFirstCandle does not match the first candle.`
            );
        }

        if (metadata.actualLastCandle !== lastCandleIso) {
            errors.add(
                `metadata.actualLastCandle does not match the last candle.`
            );
        }
    }

    return {
        isValid: errors.count === 0,
        errors,
        warnings,
        gaps,
        duplicates,
        calculatedHash: calculateHash(candles),
        candleCount: candles.length,
        firstCandle: new Date(candles[0].openTime).toISOString(),
        lastCandle: new Date(candles[candles.length - 1].openTime).toISOString(),
        intervalMilliseconds
    };
}

function printIssues(title, collector) {
    if (!collector || collector.count === 0) {
        return;
    }

    console.log("");
    console.log(`${title}: ${collector.count}`);

    for (const example of collector.examples) {
        console.log(`- ${example}`);
    }

    if (collector.count > collector.examples.length) {
        console.log(
            `- ${collector.count - collector.examples.length} additional issue(s) not displayed.`
        );
    }
}

async function main() {
    const args = parseArguments(process.argv.slice(2));

    if (!args.data) {
        throw new Error(
            "Missing --data. Example: node src/validate-data.js --data data/bnbusdt-5m-2026-q1.json"
        );
    }

    const dataPath = path.resolve(process.cwd(), args.data);
    const rawJson = await fs.readFile(dataPath, "utf8");
    const document = JSON.parse(rawJson);
    const result = validateDataset(document);

    console.log("");
    console.log("Historical Dataset Validation");
    console.log("=============================");
    console.log(`File: ${dataPath}`);
    console.log(`Candles: ${result.candleCount ?? 0}`);
    console.log(`First candle: ${result.firstCandle ?? "Unavailable"}`);
    console.log(`Last candle: ${result.lastCandle ?? "Unavailable"}`);
    console.log(`SHA-256: ${result.calculatedHash ?? "Unavailable"}`);
    console.log(`Gaps: ${result.gaps.count}`);
    console.log(`Duplicate issues: ${result.duplicates.count}`);
    console.log(`Warnings: ${result.warnings.count}`);
    console.log(`Errors: ${result.errors.count}`);

    printIssues("Validation errors", result.errors);
    printIssues("Warnings", result.warnings);
    printIssues("Candle gaps", result.gaps);
    printIssues("Duplicate timestamps", result.duplicates);

    console.log("");

    if (result.isValid) {
        console.log("RESULT: VALID");
        console.log("The dataset is ready for backtesting.");
        return;
    }

    console.error("RESULT: INVALID");
    console.error("Do not use this dataset for backtesting.");

    process.exitCode = 1;
}

if (require.main === module) {
    main().catch(error => {
        console.error("");
        console.error(`Validation failed: ${error.message}`);
        process.exitCode = 1;
    });
}

module.exports = {
    calculateHash,
    parseArguments,
    validateCandle,
    validateDataset
};
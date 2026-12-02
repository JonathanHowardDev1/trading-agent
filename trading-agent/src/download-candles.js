const fs = require("node:fs/promises");
const path = require("node:path");
const crypto = require("node:crypto");

const SOURCES = [
    {
        name: "Binance Market Data",
        baseUrl: "https://data-api.binance.vision"
    },
    {
        name: "Binance.US",
        baseUrl: "https://api.binance.us"
    }
];

const INTERVALS = {
    "1m": 60_000,
    "3m": 3 * 60_000,
    "5m": 5 * 60_000,
    "15m": 15 * 60_000,
    "30m": 30 * 60_000,
    "1h": 60 * 60_000,
    "2h": 2 * 60 * 60_000,
    "4h": 4 * 60 * 60_000,
    "6h": 6 * 60 * 60_000,
    "8h": 8 * 60 * 60_000,
    "12h": 12 * 60 * 60_000,
    "1d": 24 * 60 * 60_000
};

const PAGE_LIMIT = 1000;
const REQUEST_DELAY_MS = 125;
const REQUEST_TIMEOUT_MS = 15_000;
const MAX_REQUEST_ATTEMPTS = 4;

function sleep(milliseconds) {
    return new Promise(resolve => setTimeout(resolve, milliseconds));
}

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

function printUsage() {
    console.log(`
Historical candle downloader

Usage:
  node src/download-candles.js --symbol BNBUSDT --interval 5m --start 2026-01-01 --end 2026-03-31 --output data/bnbusdt-5m-2026-q1.json

Options:
  --symbol     Trading symbol, such as BNBUSDT
  --interval   Candle interval, such as 1m, 5m, 15m or 1h
  --start      Inclusive UTC start date or ISO timestamp
  --end        Inclusive UTC date, or exclusive ISO timestamp
  --output     Destination JSON file
`);
}

function parseDate(value, isEndDate) {
    const dateOnlyPattern = /^\d{4}-\d{2}-\d{2}$/;

    if (dateOnlyPattern.test(value)) {
        const startOfDay = Date.parse(`${value}T00:00:00.000Z`);

        if (!Number.isFinite(startOfDay)) {
            throw new Error(`Invalid date: ${value}`);
        }

        return isEndDate
            ? startOfDay + INTERVALS["1d"]
            : startOfDay;
    }

    const timestamp = Date.parse(value);

    if (!Number.isFinite(timestamp)) {
        throw new Error(`Invalid date or timestamp: ${value}`);
    }

    return timestamp;
}

function validateArguments(args) {
    const required = ["symbol", "interval", "start", "end", "output"];

    for (const name of required) {
        if (!args[name]) {
            throw new Error(`Missing required argument: --${name}`);
        }
    }

    if (!INTERVALS[args.interval]) {
        throw new Error(
            `Unsupported interval "${args.interval}". Supported intervals: ${Object.keys(INTERVALS).join(", ")}`
        );
    }

    const startTime = parseDate(args.start, false);
    const endTimeExclusive = parseDate(args.end, true);

    if (startTime >= endTimeExclusive) {
        throw new Error("The start date must be earlier than the end date.");
    }

    if (startTime >= Date.now()) {
        throw new Error("The start date cannot be in the future.");
    }

    return {
        symbol: args.symbol.toUpperCase(),
        interval: args.interval,
        intervalMilliseconds: INTERVALS[args.interval],
        startTime,
        endTimeExclusive,
        outputPath: path.resolve(process.cwd(), args.output)
    };
}

async function fetchJson(url, attempt = 1) {
    const controller = new AbortController();
    const timeout = setTimeout(
        () => controller.abort(),
        REQUEST_TIMEOUT_MS
    );

    try {
        const response = await fetch(url, {
            signal: controller.signal,
            headers: {
                "Accept": "application/json",
                "User-Agent": "bnb-trading-agent/1.0"
            }
        });

        if (!response.ok) {
            const body = await response.text();
            const retryable =
                response.status === 429 ||
                response.status >= 500;

            if (retryable && attempt < MAX_REQUEST_ATTEMPTS) {
                const retryAfter = Number(
                    response.headers.get("retry-after")
                );

                const delay = Number.isFinite(retryAfter)
                    ? retryAfter * 1000
                    : 1000 * Math.pow(2, attempt - 1);

                console.warn(
                    `Request returned ${response.status}. Retrying in ${delay} ms.`
                );

                await sleep(delay);
                return fetchJson(url, attempt + 1);
            }

            throw new Error(
                `HTTP ${response.status}: ${body.slice(0, 500)}`
            );
        }

        return await response.json();
    } catch (error) {
        if (attempt < MAX_REQUEST_ATTEMPTS) {
            const delay = 1000 * Math.pow(2, attempt - 1);

            console.warn(
                `Request failed: ${error.message}. Retrying in ${delay} ms.`
            );

            await sleep(delay);
            return fetchJson(url, attempt + 1);
        }

        throw error;
    } finally {
        clearTimeout(timeout);
    }
}

function normalizeCandle(rawCandle) {
    return {
        openTime: Number(rawCandle[0]),
        open: Number(rawCandle[1]),
        high: Number(rawCandle[2]),
        low: Number(rawCandle[3]),
        close: Number(rawCandle[4]),
        volume: Number(rawCandle[5]),
        closeTime: Number(rawCandle[6]),
        quoteVolume: Number(rawCandle[7]),
        tradeCount: Number(rawCandle[8]),
        takerBuyBaseVolume: Number(rawCandle[9]),
        takerBuyQuoteVolume: Number(rawCandle[10])
    };
}

async function downloadFromSource(source, options) {
    const candles = [];
    let nextStartTime = options.startTime;
    let pageNumber = 0;

    while (nextStartTime < options.endTimeExclusive) {
        const query = new URLSearchParams({
            symbol: options.symbol,
            interval: options.interval,
            startTime: String(nextStartTime),
            endTime: String(options.endTimeExclusive - 1),
            limit: String(PAGE_LIMIT)
        });

        const url =
            `${source.baseUrl}/api/v3/klines?${query.toString()}`;

        const response = await fetchJson(url);

        if (!Array.isArray(response)) {
            throw new Error(
                `Unexpected response from ${source.name}: ${JSON.stringify(response).slice(0, 500)}`
            );
        }

        if (response.length === 0) {
            break;
        }

        const page = response
            .map(normalizeCandle)
            .filter(candle =>
                candle.openTime >= options.startTime &&
                candle.openTime < options.endTimeExclusive
            );

        candles.push(...page);
        pageNumber++;

        const lastRawOpenTime =
            Number(response[response.length - 1][0]);

        const followingOpenTime =
            lastRawOpenTime + options.intervalMilliseconds;

        if (
            !Number.isFinite(followingOpenTime) ||
            followingOpenTime <= nextStartTime
        ) {
            throw new Error(
                "The candle downloader stopped advancing through time."
            );
        }

        nextStartTime = followingOpenTime;

        console.log(
            `Page ${pageNumber}: received ${response.length} candles, total ${candles.length}.`
        );

        if (response.length < PAGE_LIMIT) {
            break;
        }

        await sleep(REQUEST_DELAY_MS);
    }

    const uniqueCandles = Array.from(
        new Map(
            candles.map(candle => [
                candle.openTime,
                candle
            ])
        ).values()
    );

    uniqueCandles.sort(
        (left, right) =>
            left.openTime - right.openTime
    );

    return uniqueCandles;
}

async function downloadCandles(options) {
    const errors = [];

    for (const source of SOURCES) {
        console.log(`Trying ${source.name}...`);

        try {
            const candles =
                await downloadFromSource(source, options);

            if (candles.length === 0) {
                throw new Error(
                    "The source returned no candles for this range."
                );
            }

            return {
                source,
                candles
            };
        } catch (error) {
            errors.push(
                `${source.name}: ${error.message}`
            );

            console.warn(
                `${source.name} failed. Trying the next source.`
            );
        }
    }

    throw new Error(
        `Every candle source failed:\n${errors.join("\n")}`
    );
}

async function saveDataset(options, source, candles) {
    const candleHash = crypto
        .createHash("sha256")
        .update(JSON.stringify(candles))
        .digest("hex");

    const document = {
        metadata: {
            schemaVersion: 1,
            source: source.name,
            sourceBaseUrl: source.baseUrl,
            symbol: options.symbol,
            interval: options.interval,
            intervalMilliseconds:
                options.intervalMilliseconds,
            requestedStart:
                new Date(options.startTime).toISOString(),
            requestedEndExclusive:
                new Date(
                    options.endTimeExclusive
                ).toISOString(),
            actualFirstCandle:
                new Date(
                    candles[0].openTime
                ).toISOString(),
            actualLastCandle:
                new Date(
                    candles[
                        candles.length - 1
                    ].openTime
                ).toISOString(),
            candleCount: candles.length,
            downloadedAt:
                new Date().toISOString(),
            candleSha256: candleHash
        },
        candles
    };

    await fs.mkdir(
        path.dirname(options.outputPath),
        {
            recursive: true
        }
    );

    await fs.writeFile(
        options.outputPath,
        JSON.stringify(document, null, 2),
        "utf8"
    );

    return document;
}

async function main() {
    const args = parseArguments(
        process.argv.slice(2)
    );

    if (args.help) {
        printUsage();
        return;
    }

    const options = validateArguments(args);

    console.log("Downloading historical candles...");
    console.log(`Symbol: ${options.symbol}`);
    console.log(`Interval: ${options.interval}`);
    console.log(
        `Start: ${new Date(options.startTime).toISOString()}`
    );
    console.log(
        `End exclusive: ${new Date(options.endTimeExclusive).toISOString()}`
    );

    const { source, candles } =
        await downloadCandles(options);

    const document =
        await saveDataset(
            options,
            source,
            candles
        );

    console.log("");
    console.log("Download completed.");
    console.log(
        `Source: ${document.metadata.source}`
    );
    console.log(
        `Candles: ${document.metadata.candleCount}`
    );
    console.log(
        `First candle: ${document.metadata.actualFirstCandle}`
    );
    console.log(
        `Last candle: ${document.metadata.actualLastCandle}`
    );
    console.log(
        `SHA-256: ${document.metadata.candleSha256}`
    );
    console.log(
        `Saved to: ${options.outputPath}`
    );
}

if (require.main === module) {
    main().catch(error => {
        console.error("");
        console.error(
            `Download failed: ${error.message}`
        );

        process.exitCode = 1;
    });
}

module.exports = {
    downloadCandles,
    normalizeCandle,
    parseArguments,
    parseDate,
    validateArguments
};
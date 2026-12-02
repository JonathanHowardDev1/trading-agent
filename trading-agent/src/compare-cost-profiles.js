"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");
const { runBacktest } = require("./backtest");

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
        } else {
            args[name] = value;
            index++;
        }
    }

    return args;
}

function createProfileConfig(baseline, profile) {
    return {
        ...baseline,
        costMultiplier: profile.costMultiplier,
        costModel: {
            ...baseline.costModel,
            ...profile.costModel
        }
    };
}

function createConsoleRow(profileName, summary) {
    return {
        profile: profileName,
        trades: summary.closedTrades,
        wins: summary.winningTrades,
        losses: summary.losingTrades,
        winRate: `${summary.winRatePercent}%`,
        netProfit: summary.netProfitUsdt,
        netReturn: `${summary.netReturnPercent}%`,
        totalCosts: summary.totalCostsUsdt,
        endingUsdt: summary.endingUsdt,
        drawdown: `${summary.maximumDrawdownPercent}%`,
        grade: summary.grade
    };
}

async function readJson(filePath) {
    const contents = await fs.readFile(filePath, "utf8");
    return JSON.parse(contents);
}

async function main() {
    const args = parseArguments(process.argv.slice(2));

    if (!args.data) {
        throw new Error(
            "Usage: node src/compare-cost-profiles.js --data data/dataset.json"
        );
    }

    const root = process.cwd();
    const dataPath = path.resolve(root, args.data);
    const configPath = path.resolve(
        root,
        args.config || "configs/baseline.json"
    );
    const profilesPath = path.resolve(
        root,
        args.profiles || "configs/cost-profiles.json"
    );

    const dataset = await readJson(dataPath);
    const baseline = await readJson(configPath);
    const profiles = await readJson(profilesPath);
    const profileNames = [
        "expected",
        "conservative",
        "stress"
    ];

    const results = {};

    for (const profileName of profileNames) {
        const profile = profiles[profileName];

        if (!profile) {
            throw new Error(
                `Missing cost profile: ${profileName}`
            );
        }

        const config = createProfileConfig(
            baseline,
            profile
        );

        console.log(
            `Running ${profileName} cost profile...`
        );

        const result = await runBacktest({
            candles: dataset.candles,
            config,
            mode: "fast"
        });

        results[profileName] = {
            description: profile.description,
            effectiveCostModel: {
                ...config.costModel,
                costMultiplier: config.costMultiplier
            },
            summary: result.summary,
            trades: result.trades,
            events: result.events
        };
    }

    console.log("");
    console.log("Cost Profile Comparison");
    console.log("=======================");

    console.table(
        profileNames.map(profileName =>
            createConsoleRow(
                profileName,
                results[profileName].summary
            )
        )
    );

    const timestamp = new Date()
        .toISOString()
        .replace(/[:.]/g, "-");

    const outputPath = path.resolve(
        root,
        args.output ||
        `results/cost-comparison-${timestamp}.json`
    );

    const output = {
        generatedAt: new Date().toISOString(),
        dataset: dataset.metadata,
        baselineConfiguration: baseline,
        results
    };

    await fs.mkdir(
        path.dirname(outputPath),
        { recursive: true }
    );

    await fs.writeFile(
        outputPath,
        JSON.stringify(output, null, 2),
        "utf8"
    );

    console.log("");
    console.log(
        `Full comparison saved to: ${outputPath}`
    );
}

if (require.main === module) {
    main().catch(error => {
        console.error(
            `Cost comparison failed: ${error.message}`
        );

        process.exitCode = 1;
    });
}

module.exports = {
    createConsoleRow,
    createProfileConfig,
    parseArguments
};
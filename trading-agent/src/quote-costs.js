"use strict";

const fs = require("node:fs/promises");
const path = require("node:path");

const {
    Contract,
    JsonRpcProvider,
    formatEther,
    formatUnits,
    parseUnits
} = require("ethers");

const CHAIN_ID = 56;

const QUOTER_V2 =
    "0xB048Bbc1Ee6b733FFfCFb9e9CeF7375518e25997";
const WBNB =
    "0xbb4CdB9CBd36B01bD1cBaEBF2De08d9173bc095c";

const USDT =
    "0x55d398326f99059fF775485246999027B3197955";

const FEE_TIERS = [100, 500, 2500, 10000];
const USDT_DECIMALS = 18;
const APPROVAL_GAS_UNITS = 65000n;

const QUOTER_ABI = [
    "function quoteExactInputSingle((address tokenIn,address tokenOut,uint256 amountIn,uint24 fee,uint160 sqrtPriceLimitX96) params) external returns (uint256 amountOut,uint160 sqrtPriceX96After,uint32 initializedTicksCrossed,uint256 gasEstimate)"
];

function round(value, decimals = 6) {
    const factor = 10 ** decimals;
    return Math.round(value * factor) / factor;
}

async function quoteSingle(
    quoter,
    tokenIn,
    tokenOut,
    amountIn,
    fee
) {
    const result =
        await quoter
            .quoteExactInputSingle
            .staticCall({
                tokenIn,
                tokenOut,
                amountIn,
                fee,
                sqrtPriceLimitX96: 0
            });

    return {
        amountOut: result[0],
        initializedTicksCrossed:
            Number(result[2]),
        gasEstimate: result[3]
    };
}

async function quoteRoundTrip({
    quoter,
    amountUsdt,
    fee,
    gasPriceWei
}) {
    const inputUsdt = parseUnits(
        String(amountUsdt),
        USDT_DECIMALS
    );

    const buy = await quoteSingle(
        quoter,
        USDT,
        WBNB,
        inputUsdt,
        fee
    );

    const sell = await quoteSingle(
        quoter,
        WBNB,
        USDT,
        buy.amountOut,
        fee
    );

    const receivedBnb =
        Number(formatEther(buy.amountOut));

    const returnedUsdt =
        Number(
            formatUnits(
                sell.amountOut,
                USDT_DECIMALS
            )
        );

    const impliedBnbPriceUsdt =
        amountUsdt / receivedBnb;

    const totalSwapGasUnits =
        buy.gasEstimate +
        sell.gasEstimate;

    const totalGasBnb =
        Number(
            formatEther(
                totalSwapGasUnits *
                gasPriceWei
            )
        );

    const totalGasUsdt =
        totalGasBnb *
        impliedBnbPriceUsdt;

    const approvalGasBnb =
        Number(
            formatEther(
                APPROVAL_GAS_UNITS *
                gasPriceWei
            )
        );

    const oneTimeApprovalUsdt =
        approvalGasBnb *
        impliedBnbPriceUsdt;

    const quoteLossUsdt =
        amountUsdt -
        returnedUsdt;

    const recurringCostUsdt =
        quoteLossUsdt +
        totalGasUsdt;

    return {
        amountUsdt,
        feeTierPercent:
            fee / 10000,
        returnedUsdt:
            round(returnedUsdt),
        quoteLossUsdt:
            round(quoteLossUsdt),
        swapGasUnits:
            totalSwapGasUnits.toString(),
        gasUsdt:
            round(totalGasUsdt),
        recurringCostUsdt:
            round(recurringCostUsdt),
        recurringCostPercent:
            round(
                recurringCostUsdt /
                amountUsdt *
                100
            ),
        oneTimeApprovalUsdt:
            round(oneTimeApprovalUsdt),
        buyTicksCrossed:
            buy.initializedTicksCrossed,
        sellTicksCrossed:
            sell.initializedTicksCrossed
    };
}

async function main() {
    const rpcUrl =
        process.env.BSC_RPC_URL ||
        "https://bsc-dataseed.bnbchain.org";

    const provider =
        new JsonRpcProvider(
            rpcUrl,
            CHAIN_ID
        );

    const network =
        await provider.getNetwork();

    if (
        Number(network.chainId) !==
        CHAIN_ID
    ) {
        throw new Error(
            `Expected chain 56 but received ${network.chainId}.`
        );
    }

    const feeData =
        await provider.getFeeData();

    const gasPriceWei =
        feeData.gasPrice ||
        parseUnits("0.05", "gwei");

    const quoter =
        new Contract(
            QUOTER_V2,
            QUOTER_ABI,
            provider
        );

    const amounts = [10, 25, 50];
    const successful = [];
    const failures = [];

    for (const amountUsdt of amounts) {
        for (const fee of FEE_TIERS) {
            try {
                successful.push(
                    await quoteRoundTrip({
                        quoter,
                        amountUsdt,
                        fee,
                        gasPriceWei
                    })
                );
            } catch (error) {
                failures.push({
                    amountUsdt,
                    feeTierPercent:
                        fee / 10000,
                    reason:
                        error.shortMessage ||
                        error.message
                });
            }
        }
    }

    successful.sort(
        (left, right) =>
            left.amountUsdt -
            right.amountUsdt ||
            left.recurringCostUsdt -
            right.recurringCostUsdt
    );

    console.log("");
    console.log(
        "Live PancakeSwap V3 Direct Quotes"
    );
    console.log(
        "================================="
    );
    console.log(
        `Gas price: ${formatUnits(
            gasPriceWei,
            "gwei"
        )
        } Gwei`
    );

    console.table(successful);

    if (failures.length > 0) {
        console.log("");
        console.log(
            "Unavailable fee tiers:"
        );
        console.table(failures);
    }

    const timestamp =
        new Date()
            .toISOString()
            .replace(/[:.]/g, "-");

    const outputPath =
        path.resolve(
            process.cwd(),
            "results",
            `live-quotes-${timestamp}.json`
        );

    await fs.mkdir(
        path.dirname(outputPath),
        { recursive: true }
    );

    await fs.writeFile(
        outputPath,
        JSON.stringify(
            {
                generatedAt:
                    new Date().toISOString(),
                chainId: CHAIN_ID,
                quoter: QUOTER_V2,
                tokenIn: USDT,
                tokenOut: WBNB,
                gasPriceGwei:
                    formatUnits(
                        gasPriceWei,
                        "gwei"
                    ),
                successful,
                failures
            },
            null,
            2
        ),
        "utf8"
    );

    console.log(
        `Saved to: ${outputPath}`
    );
}

main().catch(error => {
    console.error(
        `Quote test failed: ${error.shortMessage ||
        error.message
        }`
    );

    process.exitCode = 1;
});
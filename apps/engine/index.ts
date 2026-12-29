import redis from "./src/redis";
import {
    placeOrder,
    cancelOrder,
    deposit,
    withdraw,
    getbalance,
    addStock,
    depth,
    publicRecentTrades,
    personalTradeHistory,
    getOpenOrders,
} from "./engine";

const publisher = redis.duplicate();
const QUEUE_KEY = "queue:orders";
const RESULT_CHANNEL = "result";

type Order = {
    requestId: string;
    ordertype:
        | "place"
        | "cancel"
        | "withdraw"
        | "deposit"
        | "balance"
        | "addstock"
        | "depth"
        | "trades"
        | "mytrades"
        | "openorders";
    symbol: string | null;
    userId: number | null;
    quantity: number | null;
    price: number | null;
    side: "asks" | "bids" | null;
    orderId: number | null;
    amount: number | null;
    limit: number | null;
};

type Fail = { ok: false; reason: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function reply(requestId: string, result: unknown) {
    await publisher.publish(RESULT_CHANNEL, JSON.stringify({ requestId, result }));
}

function handle(order: Order): unknown {
    const bad: Fail = { ok: false, reason: "invalid input" };
    const { userId, symbol, quantity, price, side, orderId, amount, limit } = order;

    switch (order.ordertype) {
        case "place":
            if (userId != null && symbol && quantity != null && price != null && side != null) {
                return placeOrder(symbol, userId, quantity, price, side);
            }
            return bad;

        case "cancel":
            if (userId != null && symbol && orderId != null) {
                return cancelOrder(symbol, userId, orderId);
            }
            return bad;

        case "deposit":
            if (userId != null && amount != null) {
                return deposit(userId, amount);
            }
            return bad;

        case "withdraw":
            if (userId != null && amount != null) {
                return withdraw(userId, amount);
            }
            return bad;

        case "balance":
            if (userId != null) {
                return getbalance(userId);
            }
            return bad;

        case "addstock":
            if (userId != null && symbol && quantity != null) {
                return addStock(userId, symbol, quantity);
            }
            return bad;

        case "depth":
            if (symbol) {
                return depth(symbol);
            }
            return bad;

        case "trades": // public: no user needed
            if (symbol && limit != null) {
                return publicRecentTrades(symbol, limit);
            }
            return bad;

        case "mytrades":
            if (userId != null && symbol && limit != null) {
                return personalTradeHistory(userId, symbol, limit);
            }
            return bad;

        case "openorders":
            if (userId != null && symbol) {
                return getOpenOrders(userId, symbol);
            }
            return bad;

        default:
            return { ok: false, reason: "unknown type" } as Fail;
    }
}

async function main() {
    // Week 2: load symbols from the database here, BEFORE the loop starts
    console.log("engine started, waiting for orders...");

    while (true) {
        let requestId: string | null = null;
        try {
            const popped = await redis.brpop(QUEUE_KEY, 0);
            if (!popped) continue;

            const [, data] = popped;
            const order: Order = JSON.parse(data);
            requestId = order.requestId;

            const result = handle(order);
            await reply(requestId, result);
        } catch (err) {
            console.error(err);
            if (requestId) {
                try {
                    await reply(requestId, { ok: false, reason: "internal error" } as Fail);
                } catch (e) {
                    console.error("failed to send error reply", e);
                }
            }
            await sleep(1000);
        }
    }
}

main();
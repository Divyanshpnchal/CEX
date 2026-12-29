import { z } from "zod";

// ============================================================
// SYMBOLS
// Week 2: initSymbols() will be called at startup with the list
// from the `stock` table. Until then we start with these two.
// ============================================================
const symbols = new Set<string>();

// zod runs this check when a request arrives, so it always sees the current Set
const symbolSchema = z.string().refine((s) => symbols.has(s), { message: "unknown symbol" });

// ============================================================
// INPUT SCHEMAS (the engine never trusts the backend blindly)
// ============================================================
const inputSchema = z.object({
    symbol: symbolSchema,
    userId: z.number().int().positive(),
    quantity: z.number().int().positive().max(100000),
    price: z.number().int().positive().max(100000000),
    side: z.enum(["asks", "bids"]),
});

const cancelinputSchema = z.object({
    symbol: symbolSchema,
    userId: z.number().int().positive(),
    orderId: z.number().int().positive(),
});

const depositcheck = z.object({
    userId: z.number().int().positive(),
    amount: z.number().int().positive().max(1000000),
});

const withdrawcheck = z.object({
    userId: z.number().int().positive(),
    amount: z.number().int().positive().max(1000000),
});

const addStockSchema = z.object({
    userId: z.number().int().positive(),
    symbol: symbolSchema,
    quantity: z.number().int().positive().max(100000),
});

const openOrdersSchema = z.object({
    userId: z.number().int().positive(),
    symbol: symbolSchema,
});

// ============================================================
// BALANCES (in memory)
// ============================================================
type balanceobject = Record<number, {
    totalBalance: number,
    lockedBalance: number,
    stocks: Record<string, { total: number, locked: number }>
}>;

export const balance: balanceobject = {};

let nextorderId = 1;

export type Orders = {
    userId: number,
    quantity: number,
    filledQty: number,
    orderId: number,
    createdAt: Date,
};

type PriceLevel = {
    totalQty: number,
    Orders: Orders[],
};

type book = Record<string, { asks: Record<number, PriceLevel>, bids: Record<number, PriceLevel> }>;

export const orderbook: book = {};

// Fills the symbol list and creates an empty book for each symbol
export function initSymbols(list: string[]) {
    symbols.clear();
    for (const s of list) {
        symbols.add(s);
        if (!orderbook[s]) {
            orderbook[s] = { asks: {}, bids: {} };
        }
    }
}

// default list until Week 2 loads it from the database
initSymbols(["AXIS", "TATA"]);

// ============================================================
// TRADES (in memory, last MAX_TRADES per symbol)
// ============================================================
type Trade = {
    tradeId: number,
    symbol: string,
    price: number,
    quantity: number,
    buyerId: number,
    sellerId: number,
    buyOrderId: number,
    sellOrderId: number,
    createdAt: Date,
};

type Trades = Record<string, Trade[]>;

const trades: Trades = {};

let nextTradeId = 1;
const MAX_TRADES = 1000;

export function recordTrade(
    symbol: string,
    price: number,
    quantity: number,
    buyerId: number,
    sellerId: number,
    buyOrderId: number,
    sellOrderId: number,
) {
    if (!trades[symbol]) {
        trades[symbol] = [];
    }

    const toadd: Trade = {
        tradeId: nextTradeId,
        symbol,
        price,
        quantity,
        buyerId,
        sellerId,
        buyOrderId,
        sellOrderId,
        createdAt: new Date(),
    };

    trades[symbol].push(toadd);
    nextTradeId++;

    if (trades[symbol].length > MAX_TRADES) {
        trades[symbol].shift(); // the oldest trade is at the front
    }
}

// ============================================================
// ORDER BOOK HELPERS
// ============================================================
export function addToBook(symbol: string, side: "asks" | "bids", price: number, order: Orders) {
    let book = orderbook[symbol];
    if (!book) {
        orderbook[symbol] = { asks: {}, bids: {} };
        book = orderbook[symbol];
    }

    const level = book[side];

    if (!level[price]) {
        level[price] = { totalQty: 0, Orders: [] };
    }

    level[price].Orders.push(order);
    level[price].totalQty += order.quantity - order.filledQty;
}

export function getBestPrice(symbol: string): { bestAsks: number | null, bestBids: number | null } | undefined {
    const book = orderbook[symbol];
    if (!book) {
        return undefined;
    }

    const asks = Object.keys(book.asks).map(Number);
    const bids = Object.keys(book.bids).map(Number);

    return {
        bestAsks: asks.length == 0 ? null : Math.min(...asks),
        bestBids: bids.length == 0 ? null : Math.max(...bids),
    };
}

export function canPlaceOrder(userId: number, side: "asks" | "bids", symbol: string, quantity: number): boolean {
    const user = balance[userId];
    if (!user) return false;

    if (side === "bids") {
        if (user.totalBalance - user.lockedBalance >= quantity) return true;
    } else {
        if (!user.stocks[symbol]) return false;
        if (user.stocks[symbol].total - user.stocks[symbol].locked >= quantity) return true;
    }

    return false;
}

// ============================================================
// MATCHING
// ============================================================
type MatchResult = {
    ok: true,
    orderId: number,
    status: "filled" | "partial" | "open" | "cancelled",
    total: number,
    filled: number,
};

export function matchBuyOrder(symbol: string, quantity: number, price: number, userId: number): MatchResult {
    const orderId = nextorderId;
    nextorderId++;
    let remaining = quantity;
    let bestask = getBestPrice(symbol)?.bestAsks;
    let selfTrade = false;

    while (remaining > 0 && bestask != null && bestask <= price) {
        const ask = orderbook[symbol].asks[bestask];

        // the seller order that is first in line
        const seller = ask.Orders[0];

        // check for self trade
        if (seller.userId == userId) {
            selfTrade = true;
            break;
        }

        // how many shares trade in this round
        const qty = Math.min(remaining, seller.quantity - seller.filledQty);

        remaining -= qty;
        seller.filledQty += qty;

        // seller gets money, loses locked shares
        balance[seller.userId].totalBalance += qty * bestask;
        balance[seller.userId].stocks[symbol].locked -= qty;
        balance[seller.userId].stocks[symbol].total -= qty;

        // buyer pays money, gets shares
        balance[userId].totalBalance -= qty * bestask;
        const stock = balance[userId].stocks;
        if (!stock[symbol]) {
            stock[symbol] = { total: 0, locked: 0 };
        }
        stock[symbol].total += qty;

        // update the level
        ask.totalQty -= qty;

        if (seller.filledQty == seller.quantity) {
            ask.Orders.splice(0, 1);
        }

        if (ask.totalQty == 0) {
            delete orderbook[symbol].asks[bestask];
        }

        // incoming order is the buyer, resting order is the seller
        // (arguments: buyerId, sellerId, buyOrderId, sellOrderId)
        recordTrade(symbol, bestask, qty, userId, seller.userId, orderId, seller.orderId);

        // update best ask (must stay after recordTrade)
        bestask = getBestPrice(symbol)?.bestAsks;
    }

    if (remaining > 0 && !selfTrade) {
        const order: Orders = {
            userId,
            quantity,
            filledQty: quantity - remaining,
            orderId,
            createdAt: new Date(),
        };
        addToBook(symbol, "bids", price, order);

        // lock the money for the part that is still waiting
        balance[userId].lockedBalance += remaining * price;
        return {
            ok: true,
            orderId,
            status: quantity == remaining ? "open" : "partial",
            total: quantity,
            filled: quantity - remaining,
        };
    }

    if (selfTrade) {
        return {
            ok: true,
            orderId,
            status: "cancelled",
            total: quantity,
            filled: quantity - remaining,
        };
    }

    return {
        ok: true,
        orderId,
        status: "filled",
        total: quantity,
        filled: quantity,
    };
}

export function matchAskOrder(symbol: string, quantity: number, price: number, userId: number): MatchResult {
    const orderId = nextorderId;
    nextorderId++;
    let remaining = quantity;
    let bestBids = getBestPrice(symbol)?.bestBids;
    let selfTrade = false;

    while (remaining > 0 && bestBids != null && bestBids >= price) {
        const level = orderbook[symbol].bids[bestBids];

        // the buyer order that is first in line
        const buyer = level.Orders[0];

        // check for self trade
        if (buyer.userId == userId) {
            selfTrade = true;
            break;
        }

        // how many shares trade in this round
        const qty = Math.min(buyer.quantity - buyer.filledQty, remaining);

        remaining -= qty;

        // seller (incoming) gets money, loses shares
        balance[userId].totalBalance += qty * bestBids;
        balance[userId].stocks[symbol].total -= qty;

        // buyer (resting) pays from locked money, gets shares
        balance[buyer.userId].totalBalance -= qty * bestBids;
        balance[buyer.userId].lockedBalance -= qty * bestBids;

        const stock = balance[buyer.userId].stocks;
        if (!stock[symbol]) {
            stock[symbol] = { total: 0, locked: 0 };
        }
        stock[symbol].total += qty;

        buyer.filledQty += qty;
        if (buyer.filledQty == buyer.quantity) {
            level.Orders.splice(0, 1);
        }

        level.totalQty -= qty;
        if (level.totalQty == 0) {
            delete orderbook[symbol].bids[bestBids];
        }

        // incoming order is the seller, resting order is the buyer
        // (arguments: buyerId, sellerId, buyOrderId, sellOrderId)
        recordTrade(symbol, bestBids, qty, buyer.userId, userId, buyer.orderId, orderId);

        // update best bid (must stay after recordTrade)
        bestBids = getBestPrice(symbol)?.bestBids;
    }

    if (remaining > 0 && !selfTrade) {
        const order: Orders = {
            userId,
            quantity,
            filledQty: quantity - remaining,
            orderId,
            createdAt: new Date(),
        };

        addToBook(symbol, "asks", price, order);

        // lock the shares that are still waiting
        balance[userId].stocks[symbol].locked += remaining;
        return {
            ok: true,
            orderId,
            status: quantity == remaining ? "open" : "partial",
            total: quantity,
            filled: quantity - remaining,
        };
    }

    if (selfTrade) {
        return {
            ok: true,
            orderId,
            status: "cancelled",
            total: quantity,
            filled: quantity - remaining,
        };
    }

    return {
        ok: true,
        orderId,
        status: "filled",
        total: quantity,
        filled: quantity,
    };
}

// ============================================================
// PLACE / CANCEL
// ============================================================
type CancelResult =
    | { ok: true; orderId: number; cancelledQty: number }
    | { ok: false; reason: string };

export function placeOrder(
    symbol: string,
    userId: number,
    quantity: number,
    price: number,
    side: "asks" | "bids",
): CancelResult | MatchResult {
    if (!inputSchema.safeParse({ symbol, userId, quantity, price, side }).success) {
        return { ok: false, reason: "invalid input" };
    }

    if (side == "asks") {
        const canplace = canPlaceOrder(userId, side, symbol, quantity);
        if (!canplace) return { ok: false, reason: "cant place order" };
        return matchAskOrder(symbol, quantity, price, userId);
    } else {
        const canplace = canPlaceOrder(userId, side, symbol, price * quantity);
        if (!canplace) return { ok: false, reason: "cant place order" };
        return matchBuyOrder(symbol, quantity, price, userId);
    }
}

type FoundOrder = {
    side: "asks" | "bids";
    price: number;
    level: PriceLevel;
    index: number;
    order: Orders;
};

// only searches, does not care who owns the order
export function findOrder(symbol: string, orderId: number): FoundOrder | null {
    const book = orderbook[symbol];
    if (!book) return null; // symbol with no book: no crash

    for (const side of ["asks", "bids"] as const) {
        for (const [price, level] of Object.entries(book[side])) {
            const index = level.Orders.findIndex(o => o.orderId === orderId);
            if (index !== -1) {
                return { side, price: Number(price), level, index, order: level.Orders[index] };
            }
        }
    }
    return null;
}

export function cancelOrder(symbol: string, userId: number, orderId: number): CancelResult {
    if (!cancelinputSchema.safeParse({ symbol, userId, orderId }).success) {
        return { ok: false, reason: "invalid input" };
    }

    const found = findOrder(symbol, orderId);

    // same message for "does not exist" and "not yours", so nothing leaks
    if (!found || found.order.userId !== userId) {
        return { ok: false, reason: "order not found" };
    }

    const { side, price, level, index, order } = found;
    const remaining = order.quantity - order.filledQty;

    // unlock what was reserved
    if (side === "asks") {
        balance[userId].stocks[symbol].locked -= remaining;
    } else {
        balance[userId].lockedBalance -= remaining * price;
    }

    // remove from the book and fix the level
    level.Orders.splice(index, 1);
    level.totalQty -= remaining;
    if (level.Orders.length === 0) {
        delete orderbook[symbol][side][price];
    }

    return { ok: true, orderId, cancelledQty: remaining };
}

// ============================================================
// MONEY: deposit, withdraw, balance
// ============================================================
type BalanceResult =
    | { ok: true; balance: number }
    | { ok: false; reason: string };

export function getOrCreateUser(userId: number) {
    let user = balance[userId];
    if (!user) {
        user = { totalBalance: 0, lockedBalance: 0, stocks: {} };
        balance[userId] = user;
    }
    return user;
}

export function deposit(userId: number, amount: number): BalanceResult {
    if (!depositcheck.safeParse({ userId, amount }).success) {
        return { ok: false, reason: "engine : inputs are invalid" };
    }

    const user = getOrCreateUser(userId);
    user.totalBalance += amount;

    return { ok: true, balance: user.totalBalance };
}

export function withdraw(userId: number, amount: number): BalanceResult {
    if (!withdrawcheck.safeParse({ userId, amount }).success) {
        return { ok: false, reason: "engine : inputs are invalid" };
    }

    const user = getOrCreateUser(userId);

    // only the free money can be withdrawn (locked money belongs to open orders)
    const available = user.totalBalance - user.lockedBalance;
    if (available < amount) {
        return { ok: false, reason: "not enough balance" };
    }

    user.totalBalance -= amount;
    return { ok: true, balance: user.totalBalance };
}

export function getbalance(userId: number): BalanceResult {
    const user = getOrCreateUser(userId);
    return { ok: true, balance: user.totalBalance };
}

// ============================================================
// TESTING HELPER: free shares (backend blocks this in production)
// ============================================================
export function addStock(
    userId: number,
    symbol: string,
    quantity: number,
): { ok: true; total: number } | { ok: false; reason: string } {
    // validate first, so bad input never creates a user
    if (!addStockSchema.safeParse({ userId, symbol, quantity }).success) {
        return { ok: false, reason: "invalid inputs" };
    }

    const user = getOrCreateUser(userId);

    if (!user.stocks[symbol]) {
        user.stocks[symbol] = { total: 0, locked: 0 };
    }

    user.stocks[symbol].total += quantity;
    return { ok: true, total: user.stocks[symbol].total };
}

// ============================================================
// READ-ONLY: depth, trades, open orders
// ============================================================
type Depth = {
    ok: true,
    symbol: string,
    asks: [number, number][],
    bids: [number, number][],
};

export function depth(symbol: string): Depth {
    const stock = orderbook[symbol];
    if (!stock) {
        return { ok: true, symbol, asks: [], bids: [] };
    }

    const asks: [number, number][] = [];
    const bids: [number, number][] = [];

    for (const [pricekey, level] of Object.entries(stock.asks)) {
        if (level.totalQty <= 0) continue;
        asks.push([Number(pricekey), level.totalQty]);
    }
    for (const [pricekey, level] of Object.entries(stock.bids)) {
        if (level.totalQty <= 0) continue;
        bids.push([Number(pricekey), level.totalQty]);
    }

    asks.sort((a, b) => a[0] - b[0]); // lowest price first
    bids.sort((a, b) => b[0] - a[0]); // highest price first

    return { ok: true, symbol, asks, bids };
}

export function publicRecentTrades(symbol: string, limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
        return { ok: false, reason: "invalid limit" };
    }

    const list = trades[symbol];
    if (!list) return { ok: true, symbol, trades: [] };

    const result = list
        .slice(-limit) // the last `limit` trades (slice makes a copy)
        .reverse() // newest first
        .map((x) => ({
            tradeId: x.tradeId,
            price: x.price,
            quantity: x.quantity,
            createdAt: x.createdAt,
        }));

    return { ok: true, symbol, trades: result };
}

export function personalTradeHistory(userId: number, symbol: string, limit: number) {
    if (!Number.isInteger(limit) || limit < 1) {
        return { ok: false, reason: "invalid limit" };
    }

    const list = trades[symbol];
    if (!list) return { ok: true, symbol, trades: [] };

    const result = list
        .filter((x) => x.buyerId === userId || x.sellerId === userId)
        .slice(-limit)
        .reverse()
        .map((x) => ({
            tradeId: x.tradeId,
            price: x.price,
            quantity: x.quantity,
            createdAt: x.createdAt,
            side: x.buyerId === userId ? "BUY" : "SELL",
        }));

    return { ok: true, symbol, trades: result };
}

type OpenOrder = {
    orderId: number,
    side: "BUY" | "SELL",
    price: number,
    quantity: number,
    filledQty: number,
    remainingQty: number,
    createdAt: Date,
};

// all orders of ONE user that are still waiting in the book
export function getOpenOrders(userId: number, symbol: string) {
    if (!openOrdersSchema.safeParse({ userId, symbol }).success) {
        return { ok: false, reason: "invalid input" };
    }

    const book = orderbook[symbol];
    if (!book) return { ok: true, symbol, orders: [] as OpenOrder[] };

    const orders: OpenOrder[] = [];

    for (const side of ["asks", "bids"] as const) {
        for (const [pricekey, level] of Object.entries(book[side])) {
            for (const o of level.Orders) {
                if (o.userId !== userId) continue; // never show other people's orders
                orders.push({
                    orderId: o.orderId,
                    side: side === "asks" ? "SELL" : "BUY",
                    price: Number(pricekey),
                    quantity: o.quantity,
                    filledQty: o.filledQty,
                    remainingQty: o.quantity - o.filledQty,
                    createdAt: o.createdAt,
                });
            }
        }
    }

    // order ids only go up, so the biggest id is the newest order
    orders.sort((a, b) => b.orderId - a.orderId);

    return { ok: true, symbol, orders };
}
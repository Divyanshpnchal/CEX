import { PrismaClient } from "./generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import express from "express";
import jwt from "jsonwebtoken";
import { hashSync, compareSync } from "bcrypt";
import cookieParser from "cookie-parser";
import cors from "cors";
import { authmiddleware } from "./Middleware";
import redis from "./src/redis";
import { z } from "zod";

const QUEUE_KEY = "queue:orders";

// ============================================================
// SYMBOLS
// Week 2: fill this Set from the `stock` table at startup.
// Until then it starts with these two.
// ============================================================
const symbols = new Set<string>(["AXIS", "TATA"]);

// zod runs this check when a request arrives, so it always sees the current Set
const symbolSchema = z.string().refine((s) => symbols.has(s), { message: "unknown symbol" });

// ============================================================
// INPUT SCHEMAS (limits match the engine)
// ============================================================
const orderObjectSchema = z.discriminatedUnion("ordertype", [
    z.object({
        ordertype: z.literal("place"),
        symbol: symbolSchema,
        userId: z.number().int().positive(),
        quantity: z.number().int().positive().max(100000),
        price: z.number().int().positive().max(100000000),
        side: z.enum(["bids", "asks"]),
    }),

    z.object({
        ordertype: z.literal("cancel"),
        symbol: symbolSchema,
        userId: z.number().int().positive(),
        orderId: z.number().int().positive(),
    }),
]);

// the route decides if it is a deposit or a withdraw, the client only sends the amount
const amountCheck = z.object({
    amount: z.number().int().positive().max(1000000),
});

const addStockCheck = z.object({
    symbol: symbolSchema,
    quantity: z.number().int().positive().max(100000),
});

const tradesQueryCheck = z.object({
    symbol: symbolSchema,
    limit: z.coerce.number().int().min(1).max(100).default(50), // query values arrive as text
});

// ============================================================
// TYPES
// ============================================================
type Fail = { ok: false; reason: string };
type Ok = { ok: true; [key: string]: unknown };
type EngineResult = Ok | Fail;

type Order = {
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

// builds a full Order, every field you don't give is null
function makeOrder(ordertype: Order["ordertype"], fields: Partial<Omit<Order, "ordertype">> = {}): Order {
    return {
        ordertype,
        symbol: null,
        userId: null,
        quantity: null,
        price: null,
        side: null,
        orderId: null,
        amount: null,
        limit: null,
        ...fields,
    };
}

// ============================================================
// TALKING TO THE ENGINE (redis queue + result channel)
// ============================================================
const RESULT_CHANNEL = "result";
const subscriber = redis.duplicate();
const pending = new Map<
    string,
    {
        resolve: (result: unknown) => void;
        reject: (reason: Error) => void;
        timer: ReturnType<typeof setTimeout>;
    }
>();

subscriber.subscribe(RESULT_CHANNEL, (err) => {
    if (err) {
        console.error("failed to subscribe", err);
        return;
    }
    console.log("subscribe successfully");
});

subscriber.on("message", (_channel, message) => {
    try {
        const reply = JSON.parse(message);
        const entry = pending.get(reply.requestId);
        if (!entry) return;
        clearTimeout(entry.timer);
        pending.delete(reply.requestId);
        entry.resolve(reply.result);
    } catch (err) {
        console.error("something went wrong on subscriber on message ", err);
    }
});

function sendOrder(order: Order): Promise<EngineResult> {
    const requestId = crypto.randomUUID();
    return new Promise<EngineResult>((resolve, reject) => {
        const timer = setTimeout(() => {
            pending.delete(requestId);
            reject(new Error("Request Time Out"));
        }, 5000);

        pending.set(requestId, { resolve: resolve as (result: unknown) => void, reject, timer });

        redis.lpush(QUEUE_KEY, JSON.stringify({ requestId, ...order })).catch((err) => {
            clearTimeout(timer);
            pending.delete(requestId);
            reject(err);
        });
    });
}

// ============================================================
// APP SETUP
// ============================================================
const app = express();
app.use(express.json());
app.use(cookieParser());
app.use(cors({ origin: "http://localhost:3000", credentials: true })); // allow this origin, and allow cookies
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

const Secret_key: string = process.env.JWT_KEY || "defaultkey";

// ============================================================
// AUTH
// ============================================================
app.post("/signup", async (req, res) => {
    const usermail = req.body.usermail;
    const password = req.body.password;

    const name = await prisma.user.findUnique({
        where: {
            email: usermail,
        },
    });

    if (name) {
        res.status(401).json({ message: "user already exist " });
        return;
    }

    const hashresult = hashSync(password, 10);

    try {
        await prisma.user.create({
            data: {
                email: usermail,
                password: hashresult,
                balance: {
                    create: {},
                },
            },
        });

        res.status(201).json({ message: "account created " });
    } catch (error) {
        res.status(404).json({ message: " something went wrong " });
    }
});

app.post("/signin", async (req, res) => {
    const usermail = req.body.usermail;
    const password = req.body.password;

    const user = await prisma.user.findUnique({
        where: {
            email: usermail,
        },
    });

    if (!user) {
        res.status(401).json({ message: "user not found " });
        return;
    }

    const hashpass = user.password;

    try {
        const result = compareSync(password, hashpass);
        if (!result) {
            res.status(401).json({ message: "password incorrect" });
            return;
        }

        const token = jwt.sign(
            {
                mail: usermail,
            },
            Secret_key,
        );

        res.cookie("auth_token", token);
        res.json({ message: "Login successful", token });
    } catch (error) {
        res.status(401).json({ message: "something went wrong" });
    }
});

// ============================================================
// MONEY: balance, deposit, withdraw
// ============================================================
app.get("/balance", authmiddleware, async (req, res) => {
    const user = req.user;
    if (!user) {
        return res.status(401).json({ message: "user not found" });
    }

    try {
        const result = await sendOrder(makeOrder("balance", { userId: user.id }));
        if (!result.ok) {
            return res.status(400).json({ message: result.reason });
        }
        res.json(result); // { ok: true, balance: <number> }
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to get balance" });
    }
});

app.post("/deposit", authmiddleware, async (req, res) => {
    const user = req.user;
    if (!user) {
        return res.status(401).json({ message: "user not found" });
    }

    const parsed = amountCheck.safeParse({ amount: req.body.amount });
    if (!parsed.success) {
        return res.status(400).json({ message: "invalid input" });
    }

    try {
        const result = await sendOrder(makeOrder("deposit", { userId: user.id, amount: parsed.data.amount }));
        if (!result.ok) {
            return res.status(400).json({ message: result.reason });
        }
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to deposit" });
    }
});

app.post("/withdraw", authmiddleware, async (req, res) => {
    const user = req.user;
    if (!user) {
        return res.status(401).json({ message: "user not found" });
    }

    const parsed = amountCheck.safeParse({ amount: req.body.amount });
    if (!parsed.success) {
        return res.status(400).json({ message: "invalid input" });
    }

    try {
        const result = await sendOrder(makeOrder("withdraw", { userId: user.id, amount: parsed.data.amount }));
        if (!result.ok) {
            return res.status(400).json({ message: result.reason });
        }
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to withdraw" });
    }
});

// ============================================================
// STOCKS
// ============================================================
app.get("/stock", authmiddleware, async (req, res) => {
    try {
        const data = await prisma.stock.findMany();
        res.json(data);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "Something went wrong " });
    }
});

// TODO: remove before production. Real exchanges never give free shares.
app.post("/addstock", authmiddleware, async (req, res) => {
    if (process.env.NODE_ENV === "production") {
        return res.status(404).json({ message: "not found" });
    }

    const user = req.user;
    if (!user) {
        return res.status(401).json({ message: "user not found" });
    }

    const parsed = addStockCheck.safeParse({
        symbol: req.body.symbol,
        quantity: req.body.quantity,
    });
    if (!parsed.success) {
        return res.status(400).json({ message: "invalid input" });
    }

    try {
        const result = await sendOrder(
            makeOrder("addstock", {
                userId: user.id,
                symbol: parsed.data.symbol,
                quantity: parsed.data.quantity,
            }),
        );
        if (!result.ok) {
            return res.status(400).json({ message: result.reason });
        }
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to add stock" });
    }
});

// ============================================================
// ORDERS: place, cancel, open orders
// ============================================================
app.post("/placeorder", authmiddleware, async (req, res) => {
    const user = req.user;
    if (!user) {
        return res.status(401).json({ message: "user not found" });
    }

    // userId always comes from the logged in user, never from the body
    const parsed = orderObjectSchema.safeParse({
        ordertype: req.body.ordertype,
        symbol: req.body.symbol,
        userId: user.id,
        quantity: req.body.quantity,
        price: req.body.price,
        side: req.body.side,
        orderId: req.body.orderId,
    });
    if (!parsed.success) {
        return res.status(400).json({ message: "Invalid Inputs" });
    }

    try {
        const p = parsed.data;
        const order =
            p.ordertype === "place"
                ? makeOrder("place", {
                      symbol: p.symbol,
                      userId: p.userId,
                      quantity: p.quantity,
                      price: p.price,
                      side: p.side,
                  })
                : makeOrder("cancel", {
                      symbol: p.symbol,
                      userId: p.userId,
                      orderId: p.orderId,
                  });

        const result = await sendOrder(order);
        if (!result.ok) {
            return res.status(400).json({ message: result.reason });
        }
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to place order" });
    }
});

// my orders that are still waiting in the book
app.get("/openorders", authmiddleware, async (req, res) => {
    const user = req.user;
    if (!user) {
        return res.status(401).json({ message: "user not found" });
    }

    const parsed = symbolSchema.safeParse(req.query.symbol);
    if (!parsed.success) {
        return res.status(400).json({ message: "Invalid symbol" });
    }

    try {
        const result = await sendOrder(makeOrder("openorders", { userId: user.id, symbol: parsed.data }));
        if (!result.ok) {
            return res.status(400).json({ message: result.reason });
        }
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to get open orders" });
    }
});

// ============================================================
// MARKET DATA
// ============================================================
// public on purpose: real exchanges show the order book to everyone
// TODO: add rate limiting (Week 4), because anyone can call this
app.get("/depth", async (req, res) => {
    const parsed = symbolSchema.safeParse(req.query.symbol);
    if (!parsed.success) {
        return res.status(400).json({ message: "Invalid symbol" });
    }

    try {
        const result = await sendOrder(makeOrder("depth", { symbol: parsed.data }));
        if (!result.ok) {
            return res.status(400).json({ message: result.reason });
        }
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to get depth" });
    }
});

// public recent trades (no user ids inside)
// TODO: add rate limiting (Week 4)
app.get("/trades", async (req, res) => {
    const parsed = tradesQueryCheck.safeParse(req.query);
    if (!parsed.success) {
        return res.status(400).json({ message: "Invalid input" });
    }

    try {
        const result = await sendOrder(
            makeOrder("trades", { symbol: parsed.data.symbol, limit: parsed.data.limit }),
        );
        if (!result.ok) {
            return res.status(400).json({ message: result.reason });
        }
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to get trades" });
    }
});

// my own fills
app.get("/mytrades", authmiddleware, async (req, res) => {
    const user = req.user;
    if (!user) {
        return res.status(401).json({ message: "user not found" });
    }

    const parsed = tradesQueryCheck.safeParse(req.query);
    if (!parsed.success) {
        return res.status(400).json({ message: "Invalid input" });
    }

    try {
        const result = await sendOrder(
            makeOrder("mytrades", {
                userId: user.id,
                symbol: parsed.data.symbol,
                limit: parsed.data.limit,
            }),
        );
        if (!result.ok) {
            return res.status(400).json({ message: result.reason });
        }
        res.json(result);
    } catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to get my trades" });
    }
});

app.listen(3002, () => {
    console.log("the backend sever has started at port 3002");
});
import redis from "./src/redis";
import { placeOrder, cancelOrder, deposit, withdraw, getbalance ,addStock, depth} from "./engine";
import { symbol } from "zod";

const publisher = redis.duplicate(); 
const QUEUE_KEY = "queue:orders";
const RESULT_CHANNEL = "result";

type Order = {
    requestId: string;
    ordertype: "place" | "cancel" | "withdraw" | "deposit" | "balance" | "addstock" | "depth";
    symbol: string | null;
    userId: number;
    quantity: number | null;
    price: number | null;
    side: "asks" | "bids" | null;
    orderId: number | null;
    amount : number | null ;
};




type Fail = { ok: false; reason: string };

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function reply(requestId: string, result: unknown) {
    await publisher.publish(RESULT_CHANNEL, JSON.stringify({ requestId, result }));
}

function handle(order: Order): unknown {
    if (order.ordertype === "place") {
        if (order.quantity != null && order.price != null && order.side != null && order.symbol) {
            return placeOrder(order.symbol, order.userId, order.quantity, order.price, order.side);
        }
        return { ok: false, reason: "invalid input" } as Fail;


    }
    if (order.ordertype === "cancel") {
        if(order.orderId != null && order.symbol ){
        return cancelOrder(order.symbol, order.userId, order.orderId);
        }
        return { ok: false, reason: "invalid input" } as Fail;

    }
    if(order.ordertype === "deposit"){
        if(order.userId && order.amount  ){
            return deposit(order.userId , order.amount);
        } 
        return { ok: false, reason: "invalid input" } as Fail;
    }
    if(order.ordertype === "balance"){
        if(order.userId){
            return getbalance(order.userId);
        }
        return { ok: false, reason: "invalid input" } as Fail;
    }
    if(order.ordertype === "withdraw"){
        if(order.userId && order.amount){
            return withdraw(order.userId , order.amount);
        }
        return { ok: false, reason: "invalid input" } as Fail;
    }
    if(order.ordertype === "addstock"){
        if(order.userId && order.symbol && order.quantity != null){
            return addStock(order.userId , order.symbol , order.quantity);
        }
        return { ok: false, reason: "invalid input" } as Fail;    
    }
    if(order.ordertype === "depth"){
        if(order.symbol){
            return depth(order.symbol);
        }
        return { ok: false, reason: "invalid input" } as Fail;    
    }

    return { ok: false, reason: "unknown type" } as Fail;
}

async function main() {
    console.log("engine started, waiting for orders...");

    while (true) {
        let requestId: string | null = null;
        try {
            const popped = await redis.brpop(QUEUE_KEY, 0);
            if (!popped) continue;

            const [, data] = popped;
            // console.log("raw data from redis" , data)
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
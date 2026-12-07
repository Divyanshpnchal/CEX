// Start the engine first (bun index.ts), then run:  bun redis-smoke-test.ts
import Redis from "ioredis";

const QUEUE_KEY = "queue:orders";
const RESULT_CHANNEL = "result";

const opts = {
    host : process.env.REDIS_HOST ?? "localhost",
    port : Number(process.env.REDIS_PORT ?? 6379),
    password : process.env.REDIS_PASSWORD || undefined,
};
const pusher = new Redis(opts);       // normal commands
const listener = new Redis(opts);     // subscribed connection can do nothing else

function check(name : string , actual : unknown , expected : unknown){
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    console.log(ok ? "PASS" : "FAIL" , "-" , name);
    if(!ok) console.log("   expected:" , expected , " got:" , actual);
}

// replies by requestId, plus a way to wait for one
const replies = new Map<string , any>();
const waiting = new Map<string , (r : any) => void>();
let replyCount = 0;

listener.on("message" , (_channel , text) => {
    replyCount++;
    const reply = JSON.parse(text);
    replies.set(reply.requestId , reply);
    waiting.get(reply.requestId)?.(reply);
});

function waitFor(requestId : string , ms = 2000) : Promise<any | null> {
    if(replies.has(requestId)) return Promise.resolve(replies.get(requestId));
    return new Promise(resolve => {
        const timer = setTimeout(() => resolve(null) , ms);
        waiting.set(requestId , r => { clearTimeout(timer); resolve(r); });
    });
}

async function send(msg : object | string){
    await pusher.lpush(QUEUE_KEY , typeof msg === "string" ? msg : JSON.stringify(msg));
}

async function main(){
    await listener.subscribe(RESULT_CHANNEL);
    console.log("listening on" , RESULT_CHANNEL);

    // 1. valid place order for user 1
    await send({ requestId : "t1" , ordertype : "place" , symbol : "AXIS" , userId : 1 ,
                 quantity : 5 , price : 290 , side : "bids" , orderId : null });
    const r1 = await waitFor("t1");
    check("1 place: ok and open" , [r1?.result.ok , r1?.result.status] , [true , "open"]);

    // 2. cancel it with the orderId from the reply
    await send({ requestId : "t2" , ordertype : "cancel" , symbol : "AXIS" , userId : 1 ,
                 quantity : null , price : null , side : null , orderId : r1?.result.orderId });
    const r2 = await waitFor("t2");
    check("2 cancel: ok and 5 cancelled" , [r2?.result.ok , r2?.result.cancelledQty] , [true , 5]);

    // 3. wrong ordertype: still gets exactly one reply, same requestId
    await send({ requestId : "t3" , ordertype : "dance" , symbol : "AXIS" , userId : 1 ,
                 quantity : null , price : null , side : null , orderId : null });
    const r3 = await waitFor("t3");
    check("3 unknown type: error reply" , [r3?.requestId , r3?.result.ok , r3?.result.reason] , ["t3" , false , "unknown type"]);

    // 4. broken JSON: nobody to answer, engine must survive
    const before = replyCount;
    await send("this is not json");
    await send({ requestId : "t4" , ordertype : "place" , symbol : "AXIS" , userId : 1 ,
                 quantity : 1 , price : 289 , side : "bids" , orderId : null });
    const r4 = await waitFor("t4");
    check("4 engine alive after broken JSON" , r4?.result.ok , true);
    check("4 broken JSON got no reply of its own" , replyCount - before , 1);

    // 5. missing fields
    await send({ requestId : "t5" , ordertype : "place" , symbol : "AXIS" , userId : 1 ,
                 quantity : null , price : 290 , side : "bids" , orderId : null });
    const r5 = await waitFor("t5");
    check("5 missing fields: error reply" , [r5?.result.ok , r5?.result.reason] , [false , "invalid input"]);

    // 6. two quick messages: each reply matches its own requestId
    await send({ requestId : "a1" , ordertype : "place" , symbol : "AXIS" , userId : 1 ,
                 quantity : 1 , price : 288 , side : "bids" , orderId : null });
    await send({ requestId : "a2" , ordertype : "place" , symbol : "AXIS" , userId : 99 ,
                 quantity : 1 , price : 288 , side : "bids" , orderId : null });   // unknown user
    const [ra1 , ra2] = await Promise.all([waitFor("a1") , waitFor("a2")]);
    check("6 a1 accepted" , [ra1?.requestId , ra1?.result.ok] , ["a1" , true]);
    check("6 a2 rejected" , [ra2?.requestId , ra2?.result.ok] , ["a2" , false]);

    // 7. bad values go through zod inside placeOrder
    await send({ requestId : "t7" , ordertype : "place" , symbol : "AXIS" , userId : 1 ,
                 quantity : 0 , price : 290 , side : "bids" , orderId : null });
    const r7 = await waitFor("t7");
    check("7 quantity 0: invalid input" , [r7?.result.ok , r7?.result.reason] , [false , "invalid input"]);

    // clean up the orders left in the book (t4 and a1)
    for(const [id , orderId] of [["c4" , r4?.result.orderId] , ["c6" , ra1?.result.orderId]] as const){
        await send({ requestId : id , ordertype : "cancel" , symbol : "AXIS" , userId : 1 ,
                     quantity : null , price : null , side : null , orderId });
        await waitFor(id);
    }

    await pusher.quit();
    listener.disconnect();
}

main();

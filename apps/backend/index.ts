import { PrismaClient } from "./generated/prisma/client";
import { PrismaPg } from "@prisma/adapter-pg";
import express from "express";
import jwt from "jsonwebtoken";
import { hashSync, compareSync } from "bcrypt";
import cookieParser from "cookie-parser";
import cors from "cors";
import { authmiddleware } from "./Middleware"
import redis from "./src/redis";
import {boolean, literal, string, z}from "zod";
const QUEUE_KEY = "queue:orders";


const orderObjectSchema = z.discriminatedUnion("ordertype", [
  z.object({
    ordertype: z.literal("place"),
    symbol: z.enum(["AXIS", "TATA"]),
    userId: z.number().int().positive(),
    quantity: z.number().int().positive(),
    price: z.number().positive().int().max(100000),
    side: z.enum(["bids", "asks"]),
  }),

  z.object({
    ordertype: z.literal("cancel"),
    symbol: z.enum(["AXIS", "TATA"]),
    userId: z.number().int().positive(),
    orderId: z.number().int().positive(),
  }),
]);

const symbolCheck = z.enum(["AXIS", "TATA"]);

 
type Result = {
    ok : boolean ,
    orderId : number ,
    status : "filled" | "partial" | "open"|"cancelled" ,
    total : number ,
    filled : number
}

type d_w_Result = | {ok : true , result : string} | {ok : false , reason : string};

type Order = {
    ordertype: "place" | "cancel" | "withdraw" | "deposit" | "balance" | "addstock" | "depth";
    symbol: string | null;
    userId: number | null;
    quantity: number | null;
    price: number | null;
    side: "asks" | "bids" | null;
    orderId: number | null;
    amount : number | null ;
};



//subscriber
const RESULT_CHANNEL = "result";
const subscriber = redis.duplicate();
const pending = new Map<string , {resolve : (result : unknown)=>void  , reject : (reason : Error) => void  , timer : ReturnType<typeof setTimeout>}>();
subscriber.subscribe(RESULT_CHANNEL ,(err)=>{
    if(err){
        console.error("failed to subscribe" , err);
        return;
    }
    console.log("subscribe successfully");
})

subscriber.on("message" , (channel , message)=>{
    try{
        const reply = JSON.parse(message);
        const result = pending.get(reply.requestId) ;
        if(!result)return ;
        const {resolve , reject , timer } = result;
        clearTimeout(timer);
        pending.delete(reply.requestId);
        resolve(reply.result);         
    }catch(err){
        console.error("something went wrong on subscribler on message " , err)
    }
})

function sendOrder(order : Order){
    const requestId = crypto.randomUUID();
    return new Promise((resolve ,reject)=>{
        const timer = setTimeout(()=>{
            pending.delete(requestId);
            reject(new Error("Request Time Out"));
        },5000);

        pending.set(requestId , {resolve , reject , timer});
        redis.lpush(QUEUE_KEY,JSON.stringify({requestId , ...order})).catch((err)=>{clearTimeout(timer); pending.delete(requestId); reject(err)});



    })

}




const app = express();
app.use(express.json());
app.use(cookieParser());
app.use(cors({ origin: "http://localhost:3000", credentials: true })); // this says allow request coming from this origin and credential true says allow cookies
const adapter = new PrismaPg({ connectionString: process.env.DATABASE_URL });
const prisma = new PrismaClient({ adapter });

const Secret_key: string = process.env.JWT_KEY || "defaultkey";


app.post("/signup", async (req, res) => {
    const usermail = req.body.usermail;
    const password = req.body.password;

    const name = await prisma.user.findUnique({
        where: {
            email: usermail
        }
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
                balance : {
                    create : {}
                }
            }
        });

        res.status(201).json({ message: "account created " });
    }
    catch (error) {
        res.status(404).json({ message: " something went wrong " });
    }
});

app.post("/signin", async (req, res) => {
    const usermail = req.body.usermail;
    const password = req.body.password;

    const user = await prisma.user.findUnique({
        where: {
            email: usermail,
        }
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

        const token = jwt.sign({
            mail: usermail
        }, Secret_key);

        res.cookie("auth_token", token);
        res.json({ message: "Login successful", token });



    }
    catch (error) {
        res.status(401).json({ message: "something went wrong" });
    }
});

app.get("/balance" , authmiddleware ,async (req , res)=>{
    const user = req.user;
    if(!user){
        return  res.status(401).json({message : "user not found"});
    }

    try{
        const order : Order = { 
            ordertype: "balance",
            symbol: null,
            userId: user.id ,
            quantity: null, 
            price: null ,
            side: null,
            orderId: null,
            amount : null ,
        }    
        const result  = await sendOrder(order) as d_w_Result;
        if(!result.ok){
            res.status(401).json({message : result.reason});
            return ;
        }
        res.json(result.result)
    }
    catch(err){
        console.error(err);
        res.status(500).json({ message: "failed to get balance" });        
    }

})

const depositcheck = z.object({
    ordertype : z.literal("deposit"),
    amount : z.number().int().positive().max(1000000)
})
const withdrawcheck = z.object({
    ordertype : z.literal("withdraw"),
    amount : z.number().int().positive().max(1000000)
})

app.post("/deposit" , authmiddleware ,async(req , res)=>{
    const user = req.user ;

    if(!user){
        return  res.status(401).json({message : "user not found"});
    }

    try{
        if(!depositcheck.safeParse({ordertype : req.body.ordertype , amount : req.body.amount}).success ){
            res.status(400).json({message : "invalid input"});
            return;
        }
        

        const order : Order = { 
            ordertype: "deposit",
            symbol: null,
            userId: user.id ,
            quantity: null, 
            price: null ,
            side: null,
            orderId: null,
            amount : req.body.amount
        }

        const result = await sendOrder(order) as d_w_Result;
        if(!result.ok){
            res.status(400).json({message : result.reason});
            return ;
        }
        res.json(result.result)


    }catch(err){
        console.error(err);
        res.status(500).json({message : "failed to deposit"});
    } 


})


app.post("/withdraw" , authmiddleware ,async (req , res)=>{
    const user = req.user ;

    if(!user){
        return  res.status(401).json({message : "user not found"});
    }

    try{
        if(!withdrawcheck.safeParse({ordertype : req.body.ordertype , amount : req.body.amount}).success ){
            res.status(500).json({message : "invalid input"});
            return;
        }
        

        const order : Order = { 
            ordertype: "withdraw",
            symbol: null,
            userId: user.id ,
            quantity: null, 
            price: null ,
            side: null,
            orderId: null,
            amount : req.body.amount
        }

        const result = await sendOrder(order) as d_w_Result;
        if(!result.ok){
            res.status(401).json({message : result.reason});
            return ;
        }
        res.json(result.result)


    }catch(err){
        console.error(err);
        res.status(500).json({message : "failed to withdraw"});
    } 


})


app.get("/stock" , authmiddleware , async (req ,res)=>{
    try{
        console.log("reached at stock ")
        const data = await prisma.stock.findMany();
        res.json(data)
    }
    catch(err){
        console.error(err)
        res.status(401).json({message : "Something went wrong "})
    }


})



app.post("/placeorder" , authmiddleware , async (req , res)=>{
    const user = req.user;
    if(!user){
        return  res.status(401).json({message : "user not found"});
    }
    try{
        const order = {
            ordertype : req.body.ordertype,
            symbol : req.body.symbol,
            userId : user.id,
            quantity : req.body.quantity ?? null,
            price : req.body.price ?? null,
            side : req.body.side ?? null ,
            orderId : req.body.orderId ?? null,
            amount : null
        }
        if(!orderObjectSchema.safeParse(order).success){
            res.status(400).json({message : "Invalid Inputs"})
            return ;
        }

        const result  = await sendOrder(order) as Result;
        if (!result.ok) {
            return res.status(400).json(result);
        }

        res.json(result);
        
        
    }
    catch(err){
        console.error(err);
        res.status(500).json({message : "failed to place order"});
    }    



})


app.post("/addStock" , async(req , res)=>{
    const user = req.user ;
    if(!user){
        return  res.status(401).json({message : "user not found"});
    }

    try{
        const order :Order = {
            ordertype : "addstock",
            symbol : req.body.symbol,
            userId : user.id,
            quantity : req.body.quantity ?? null,
            price : req.body.price ?? null,
            side : req.body.side ?? null ,
            orderId : req.body.orderId ?? null,
            amount : req.body.amount ?? null            
        }

        const result = await sendOrder(order) as Result ;
        if (!result.ok) {
            return res.status(400).json(result);
        }

        res.json(result);
        
    }catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to add stock" });
    }


})


app.get("/depth" , async(req , res)=>{
     const parsed = symbolCheck.safeParse(req.query.symbol);
    if(!parsed.success){
        return res.status(400).json({ message: "Invalid symbol" });
    }
  
    try{
        const order :Order = {
            ordertype : "depth",
            symbol : parsed.data,
            userId : null,
            quantity :  null,
            price :  null,
            side :  null ,
            orderId :  null,
            amount : null            
        } 
        const result = await sendOrder(order) as Result ;
        if (!result.ok) {
            return res.status(400).json(result);
        }

        res.json(result);
        
    }catch (err) {
        console.error(err);
        res.status(500).json({ message: "failed to get depth" });
    }
})


app.listen(3002, () => { console.log("the backend sever has started at port 3002") });
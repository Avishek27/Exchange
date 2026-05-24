import { OrderBook, type Fill, type Order } from "./orderBook";
import fs from "fs";
import { CANCEL_ORDER, CREATE_ORDER, ON_RAMP, type MessageFromApi } from "../types/fromApi";
import { RedisManager } from "../RedisManager";
import { ORDER_UPDATE, TRADE_ADDED } from "../types";





export const BASE_ASSET = "INR";

interface UserBalance{
    [key: string]: {
        available: number,
        locked: number,
    }
}


interface orderBookSnapShot {
    bids: Order[];
    asks: Order[];
    baseAsset: string;
    lastTradeId: number;
    currentPrice: number;
}



export class Engine{
    private orderbooks: OrderBook[] = [];
    private balances: Map<string,UserBalance> = new Map();


    constructor(){
        let snapshot =null;
        try{
           if(process.env.WITH_SNAPSHOT){
            snapshot = fs.readFileSync("./snapshot.json");
           }
        }catch(e){
            console.log("no snapshot");
        }

        if(snapshot){
            const valueSnap = JSON.parse(snapshot.toString());
            this.orderbooks = valueSnap.orderbooks.map((o: orderBookSnapShot) => new OrderBook(o.bids,o.asks,o.baseAsset,o.lastTradeId,o.currentPrice));
            this.balances = new Map(valueSnap.balances);
        }else{
            this.orderbooks = [new OrderBook([],[],`TATA`,0,0)];
            //this.setBalances();
        }

        setInterval(() => {
            //saveSnap
        })
    }

    saveSnapShot(){
        const valueSnap = {
            orderbooks: this.orderbooks.map(o => o.getSnapShot()),
            balances: Array.from(this.balances.entries())
        }

        fs.writeFileSync("./snapshot.json",JSON.stringify(valueSnap));
    }
    

    process({message,clientId}: {message: MessageFromApi,clientId: string}){
        
        switch(message.type){
            case CREATE_ORDER: 
                try{
                    const {executedQty,fills,orderId} = this.createOrder(message.data.market,message.data.price,message.data.quantity,message.data.side,message.data.userId);
                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "ORDER_PLACED",
                        payload: {
                            orderId,
                            executedQty,
                            fills
                        }
                    })
                }catch(e){
                    console.log(e);
                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "ORDER_CANCELLED",
                        payload: {
                            orderId: "",
                            executedQty: 0,
                            remainingQty: 0,
                        }
                    })
                }
            break;

            case CANCEL_ORDER: 
               try{
                const orderId = message.data.orderId;
                const cancelMarket = message.data.market;
                const cancelOrderbook = this.orderbooks.find(o => o.ticker() === cancelMarket);

                const quoteAsset = cancelMarket.split("_")[1];

                if(!cancelOrderbook){
                    throw new Error("No orderbook found");
                }
                    const order = cancelOrderbook?.asks.find(o => o.orderId === orderId) || cancelOrderbook?.bids.find(o => o.orderId === orderId) ;
                    

                    if(!order){
                        console.log("No order found");
                        throw new Error("No order found");
                    }

                    if(order.side === "buy"){
                        const price = cancelOrderbook.cancelBid(order);
                        const leftQuantity = (order.quantity - order.filled) * order.price;
                        
                        //@ts-ignore
                        this.balances.get(order.userId)[BASE_ASSET]?.available += leftQuantity;
                        
                        //@ts-ignore
                        this.balances.get(order.userId)[BASE_ASSET]?.locked -= leftQuantity;
                        
                        if(price){
                            this.sendUpdatedDepthAt(price.toString(),cancelMarket);
                        }
                    }else{
                        const price = cancelOrderbook.cancelAsk(order);
                        const leftQuantity = (order.quantity - order.filled) * order.price;
                        
                        //@ts-ignore
                        this.balances.get(order.userId)[BASE_ASSET]?.available += leftQuantity;
                        
                        //@ts-ignore
                        this.balances.get(order.userId)[BASE_ASSET]?.locked -= leftQuantity;
                        
                        if(price){
                            this.sendUpdatedDepthAt(price.toString(),cancelMarket);
                        }
                    }


                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "ORDER_CANCELLED",
                        payload: {
                            orderId,
                            executedQty: 0,
                            remainingQty: 0
                        }
                    });
                }catch(e){
                   throw new Error("Error while cancelling order");
                   console.log(e);
               }
               break;

            case "GET_OPEN_ORDERS": 
                try{
                   const openOrderBook = this.orderbooks.find(o => o.ticker() === message.data.market);

                   if(!openOrderBook){
                    throw new Error("No orderbook found");
                   }

                   const openOrders = openOrderBook.getOpenOrders(message.data.userId);

                   RedisManager.getInstance().sendToApi(clientId, {
                    type: "OPEN_ORDERS",
                    payload: openOrders
                   });

                }catch(e){
                  console.log(e);
                }
                break;
            case "ON_RAMP": 
               const userId = message.data.userId;
               const amount = Number(message.data.amount);
               this.onRamp(userId,amount);
               break;
            
            case "GET_DEPTH":
                try{
                   const market = message.data.market;
                   const orderbook = this.orderbooks.find(o => o.ticker() === market);

                   if(!orderbook){
                    throw new Error("No orderbook found");
                   }
                   RedisManager.getInstance().sendToApi(clientId,{
                    type: "DEPTH",
                    payload: orderbook.getDepth()
                   });

                }catch(e){
                    console.log(e);
                    RedisManager.getInstance().sendToApi(clientId, {
                        type: "DEPTH",
                        payload: {
                            bids: [],
                            asks: []
                        }
                    })
                }
                break;
        }
    }


    addOrderBook(orderBook: OrderBook){
        this.orderbooks.push(orderBook);
    }

    createOrder(market: string,price: string,quantity:string,side: "buy" | "sell",userId: string){
       const orderbook = this.orderbooks.find(o => o.ticker() === market);
       const baseAsset = market.split("_")[0]!;
       const quoteAsset = market.split("_")[1]!;

       if(!orderbook){
        throw new Error("No orderbook present");
       }

       this.checkAndLockedFunds(baseAsset,quoteAsset,side,userId,quoteAsset,price,quantity);
       
       const order: Order = {
        price: Number(price),
        quantity: Number(quantity),
        orderId: Math.random().toString(36).substring(2,15) + Math.random().toString(36).substring(2,15),
        filled: 0,
        side,
        userId
       }

       const {executedQty,fills} = orderbook.addOrder(order);

       this.updateBalance(userId,baseAsset,quoteAsset,side,fills,executedQty);
       //DB,WS, Redis stuff

       this.createDbTrades(fills, market, userId);
       this.updateDbOrders(order, executedQty, fills, market);
       this.publishWsDepthUpdates(fills,price,side,market);
       this.publishWsTrades(fills,userId,market);


       return {
        executedQty,
        fills,
        orderId: order.orderId
       }
    }
    
    updateDbOrders(order: Order,executedQty: number,fills: Fill[],market: string){
       
        RedisManager.getInstance().pushMessage({
            type: ORDER_UPDATE,
            data: {
                orderId: order.orderId,
                executedQty: executedQty,
                market: market,
                price: order.price.toString(),
                quantity: order.quantity.toString(),
                side: order.side,
            }
        });

        fills.forEach(fill => {
            RedisManager.getInstance().pushMessage({
                type: ORDER_UPDATE,
                data: {
                    orderId: fill.makerOrderId,
                    executedQty: fill.qty
                }
            })
        });


    }


    createDbTrades(fills: Fill[],market: string,userId: string){
      fills.forEach(fill => {
        RedisManager.getInstance().pushMessage({
            type: TRADE_ADDED,
            data: {
                market: market,
                id: fill.tradeId.toString(),
                isBuyerMaker: fill.otherUserId === userId,
                price: fill.price,
                quantity: fill.qty.toString(),
                quoteQuantity: (fill.qty * Number(fill.price)).toString(),
                timestamp: Date.now()
            }
        })
      })
    }

    sendUpdatedDepthAt(price: string,market: string){
      
        const orderBook = this.orderbooks.find(o => o.ticker() === market);
        
        if(!orderBook){
            return;
        }

        const depth = orderBook.getDepth();

        const updatedBids = depth?.bids.filter(x => x[0] === price);
        const updatedAsks = depth?.asks.filter(x =>  x[0] === price);

        RedisManager.getInstance().publishMessage(`depth@${market}`, {
            stream: `depth@${market}`,
            data: {
                a: updatedAsks.length ? updatedAsks : [[price, "0"]],
                b: updatedBids.length ? updatedBids : [[price, "0"]],
                e: "depth"
            }
        });
    }

    publishWsTrades(fills: Fill[],userId: string,market: string) {
        fills.forEach(fill => {
            RedisManager.getInstance().publishMessage(`trade@${market}`, {
                stream: `trade@${market}`,
                data: {
                    e: "trade",
                    t: fill.tradeId,
                    m: fill.otherUserId === userId, // TODO: Is this right?
                    p: fill.price,
                    q: fill.qty.toString(),
                    s: market,
                }
            });
        });
    }


    publishWsDepthUpdates(fills: Fill[],price: string, side: 'buy'| 'sell',market: string){
        const orderBook = this.orderbooks.find(o => o.ticker() === market);
        
        if(!orderBook){
            return;
        }
        
        const depth = orderBook.getDepth();
        if(side === "buy"){
            //From all the asks in depth.asks, keep only those asks whose price exists in the fills list.
            const updatedAsks = depth?.asks.filter(x => fills.map(f => f.price).includes(x[0].toString()));
            const updatedBid = depth?.bids.find(x => x[0] === price);

            console.log("publish ws depth updates");
             
            RedisManager.getInstance().publishMessage(`depth@${market}`,{
                stream: `depth@${market}`,
                data: {
                    a: updatedAsks,
                    b: updatedBid ? [updatedBid] : [],
                    e: "depth"
                }
            });
        }
        if(side === "sell"){
            const updatedBids = depth?.bids.filter(x => fills.map(f => f.price).includes(x[0].toString()));
            const updatedAsk = depth?.asks.find(x => x[0] === price);

            console.log('publish ws depth updates');
            RedisManager.getInstance().publishMessage(`depth@${market}`, {
               stream: `depth@${market}`,
               data: {
                   a: updatedAsk ? [updatedAsk] : [],
                   b: updatedBids,
                   e: "depth"
               }
           });
        }
    }


    onRamp(userId: string,amount: number){
      
        const userBalance = this.balances.get(userId);
        if(!userBalance){
            this.balances.set(userId,{
                [BASE_ASSET]: {
                    available: amount,
                    locked: 0
                }
            });
        }else{
            userBalance[BASE_ASSET]!.available += amount;
        }

    }

    updateBalance(userId: string,baseAsset: string,quoteAsset: string,side: "buy" | "sell",fills: Fill[],executedQty: number){
        if(side === "buy"){
            fills.forEach(fill => {

                //Quote Asset available and locked
                //@ts-ignore
                this.balances.get(fill.otherUserId)[quoteAsset]?.available += (fill.quantity * fill.price);
                //@ts-ignore
                this.balances.get(fill.otherUserId)[quoteAsset]?.locked -= (fill.quantity * fill.price);

                //Base Asset available and locked
                //@ts-ignore
                this.balances.get(fill.otherUserId)[baseAsset]?.locked -= (fill.quantity);
                //@ts-ignore
                this.balances.get(fill.otherUserId)[baseAsset]?.available += (fill.quantity);
            })
        }else{
         fills.forEach(fill => {

                //Quote Asset available and locked
                //@ts-ignore
                this.balances.get(fill.otherUserId)[quoteAsset]?.locked -= (fill.quantity * fill.price);
                //@ts-ignore
                this.balances.get(fill.otherUserId)[quoteAsset]?.available += (fill.quantity * fill.price);
                //Base Asset available and locked
                //@ts-ignore
                this.balances.get(fill.otherUserId)[baseAsset]?.available += (fill.quantity);
                //@ts-ignore
                this.balances.get(fill.otherUserId)[baseAsset]?.locked -= (fill.quantity);
            })   
        }
    }




    checkAndLockedFunds(baseAsset: string,quoteAsset: string,side: "buy" | "sell",userId: string,asset: string,price:string,quantity: string){
      const userBalance = this.balances.get(userId);
        if(side === "buy"){
        

        if (!userBalance) {
            throw new Error("User balance not found");
        }

        if (
            (userBalance[quoteAsset]?.available || 0)
            <
            Number(price) * Number(quantity)
        ) {
            throw new Error("Insufficient Funds");
        }
        
        //@ts-ignore
        userBalance[quoteAsset]?.available -=
            Number(price) * Number(quantity);
        //@ts-ignore
        userBalance[quoteAsset].locked +=
            Number(price) * Number(quantity);
      }
      else{
        if (!userBalance) {
            throw new Error("User balance not found");
        }
        if (
            (userBalance[baseAsset]?.available || 0)
            <
            Number(price) * Number(quantity)
        ) {
            throw new Error("Insufficient Funds");
        }
        
        //@ts-ignore
        userBalance[baseAsset]?.available -=
            Number(price) * Number(quantity);
        //@ts-ignore
        userBalance[baseAsset].locked +=
            Number(price) * Number(quantity);
      }
    }

}
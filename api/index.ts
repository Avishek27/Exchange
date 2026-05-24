import express from "express";
import cors from "cors";
import { orderRouter } from "./routes/order";
import { tradesRouter } from "./routes/trades";
import { depthRouter } from "./routes/depth";
import { tickerRouter } from "./routes/ticker";
import { klinesRouter } from "./routes/klines";


const app = express();


app.use(express.json());
app.use(cors());


app.use("api/v1/order",orderRouter);
app.use("api/v1/trades",tradesRouter);
app.use("api/v1/depth",depthRouter);
app.use("api/v1/ticker",tickerRouter);
app.use("api/v1/klines",klinesRouter);


app.listen(3000,() => {
    console.log("server is running on port 3000");
})

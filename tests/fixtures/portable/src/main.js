import { increment } from "./score.js";
const counter = document.querySelector("#score");
document.querySelector("#star").onclick = () => counter.value = increment(Number(counter.value));
document.querySelector("#restart").onclick = () => counter.value = 0;

import { duration } from "./rules.js";

const board = document.querySelector("canvas");
const score = document.querySelector("#score");
const time = document.querySelector("#time");
const sound = document.querySelector("audio");
let timer, dragging;
function restart() {
  time.value = duration;
  score.value = 0;
  clearInterval(timer);
  timer = setInterval(() => {
    if (--time.value === 0) clearInterval(timer);
  }, 1000);
}
function hit(event, stage) {
  if (event.isTrusted && +time.value && +score.value === stage) {
    score.value = stage + 1;
    sound.play();
  }
}
board.onpointerdown = event => {
  dragging = event.offsetX < board.clientWidth * .3;
  if (dragging && event.pointerType === "touch") hit(event, 0);
};
board.onpointermove = event => {
  if (dragging && event.buttons && event.offsetX > board.clientWidth * .7) hit(event, 1);
};
board.onpointerup = () => dragging = false;
board.onkeydown = event => {
  if (event.key === "ArrowRight") hit(event, 2);
};
document.querySelector("button").onclick = restart;
restart();

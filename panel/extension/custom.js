// custom.js: your slot for popup behavior mods. It loads after popup.js. The popup dispatches
// window event "aside-pulse:render" with the current snapshot in event.detail after every render
// pass, so your changes survive refreshes. Comments are allowed here and nowhere else in the kit.
// Example:
//
// window.addEventListener("aside-pulse:render", (event) => {
//   if (event.detail?.lit) document.body.classList.add("my-lit");
//   else document.body.classList.remove("my-lit");
// });

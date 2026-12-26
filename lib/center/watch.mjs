// Shared leg watchdog lives in lib/watch.mjs so root modules can use it
// without reaching into Center internals; Center code keeps this path.
export * from "../watch.mjs";

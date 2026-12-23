// Wrangler's Text module rule turns these into string imports at build time.
declare module "*.txt" {
  const content: string;
  export default content;
}
declare module "*.svg" {
  const content: string;
  export default content;
}

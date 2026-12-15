declare module "*.png" {
  const url: string;
  export default url;
}

/** Stylesheets Vite bundles; a side-effect import of one carries no types. */
declare module "*.css";

/** A file's text, through Vite's `?raw`: the /design page reads tokens.css this way. */
declare module "*.css?raw" {
  const text: string;
  export default text;
}

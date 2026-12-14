declare module "*.png" {
  const url: string;
  export default url;
}

/** Stylesheets Vite bundles; a side-effect import of one carries no types. */
declare module "*.css";

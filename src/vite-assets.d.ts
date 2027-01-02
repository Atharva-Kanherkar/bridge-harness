declare module "*?worker&url" {
  const url: string;
  export default url;
}

declare module "*.woff2" {
  const url: string;
  export default url;
}

declare module "*.css?raw" {
  const css: string;
  export default css;
}

declare module "*.md?raw" {
  const text: string;
  export default text;
}

declare module "*.js?raw" {
  const source: string;
  export default source;
}

declare module "*.html?raw" {
  const html: string;
  export default html;
}

declare module "*.excalidraw?raw" {
  const scene: string;
  export default scene;
}

// babel-preset-expo carries the React Compiler (on in app.json) and the
// worklets plugin Reanimated needs.
module.exports = function config(api) {
  api.cache(true)
  return { presets: ['babel-preset-expo'] }
}

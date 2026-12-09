const stripLocalDevServerFallback = ({ types }) => ({
  name: 'strip-local-dev-server-fallback',
  visitor: {
    StringLiteral(path) {
      if (path.node.value === 'http://localhost:8081/') {
        path.replaceWith(types.stringLiteral(''));
      }
    },
  },
});

module.exports = function (api) {
  api.cache(true);
  const isProduction = process.env.BABEL_ENV === 'production' || process.env.NODE_ENV === 'production';
  return {
    presets: ['babel-preset-expo'],
    plugins: [
      ...(isProduction
        ? [
            ['babel-plugin-transform-remove-console', { exclude: ['error', 'warn', 'info'] }],
            stripLocalDevServerFallback,
          ]
        : []),
      'react-native-worklets/plugin',
    ],
  };
};

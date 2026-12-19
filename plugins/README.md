# Local plugins

Plugins are trusted ES modules loaded from this directory at startup (`.js` or `.mjs`). They run with full server privileges, so only install code you trust.

Set `AI_PROXY_PLUGINS` to load plugins from another directory.

A plugin exports an object as its default export:

```js
export default {
  name: "my-provider-quirks",
  provider: "my-provider", // one ID, an array of IDs, or omit for all providers
  hooks: {
    baseUrl({ providerName, provider }) {
      return provider.baseUrl.replace(/\/$/, "");
    },
    headers({ providerName, provider }) {
      return { "X-Custom-Header": "value" };
    },
    prepareRequest({ endpoint, body, url }) {
      return { body: { ...body, custom_option: true } };
    },
    async discoverModels({ provider, apiKey, fetch, timeoutMs }) {
      // Return undefined to use the normal /models discovery.
      return { models: ["model-a", "model-b"], message: "Connected via plugin." };
    }
  }
};
```

See `example-provider.mjs.example`. It is not loaded because of its extension.

## Hook order

For each provider, matching plugins run in filename order:

- `baseUrl` can adjust the resolved provider URL.
- `headers` merges extra request headers.
- `prepareRequest` can rewrite the final URL, JSON body, and headers after model mapping and format translation.
- `discoverModels` replaces the default model-discovery request when it returns a result.

Plugins do not receive saved keys except during `discoverModels`, where the key currently being tested is supplied. Do not log or return API keys.

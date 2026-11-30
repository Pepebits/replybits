import { AsyncLocalStorage } from "node:async_hooks";
import es from "./es.js";
import en from "./en.js";

// The panel's languages. Each request runs inside withRequest(): the pages read `t` and get the words of that
// request's language. Outside a request (the command line, the logs) it is Spanish, as before.
export const LANGS = { es, en };
export const DEFAULT_LANG = "es";
export const validLang = (v) => (typeof v === "string" && Object.hasOwn(LANGS, v) ? v : null);
export const strings = (lang = DEFAULT_LANG) => LANGS[validLang(lang) ?? DEFAULT_LANG];

// What a page needs to know about the request it answers: { lang, theme, nav, here }.
const context = new AsyncLocalStorage();
export const withRequest = (ctx, work) => context.run(ctx, work);
export const requestContext = () => context.getStore() ?? {};

// The words of the current request's language: `t.login.title`.
export const t = new Proxy(
  {},
  {
    get: (_target, key) => strings(context.getStore()?.lang)[key],
    has: (_target, key) => key in strings(context.getStore()?.lang),
  },
);

// "Hola {name}" + { name: "Ana" } -> "Hola Ana"
export const fill = (text, vars = {}) => String(text).replace(/\{(\w+)\}/g, (_m, k) => (vars[k] ?? "").toString());

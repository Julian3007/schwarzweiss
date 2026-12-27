// The interface texts: the browser's language at first, then what the person chose. German fills a gap.
export const LANGS = { de: 'Deutsch', en: 'English', es: 'Español' };
const KEY = 'sw.lang';
const texts = {};
export let lang = 'de';
const load = async (l) => { texts[l] ??= await (await fetch(`/i18n/${l}.json`)).json(); };

export async function setLang(l, keep = true) {
  lang = l in LANGS ? l : 'de';
  await Promise.all([load('de'), load(lang)]);
  if (keep) localStorage.setItem(KEY, lang);
  document.documentElement.lang = lang;
}
export const firstLang = () => localStorage.getItem(KEY) || (navigator.languages || []).map((l) => l.slice(0, 2)).find((l) => l in LANGS) || 'en';
export const t = (key, fill = {}) => (texts[lang]?.[key] ?? texts.de?.[key] ?? key).replace(/\{(\w+)\}/g, (_, k) => fill[k] ?? '');

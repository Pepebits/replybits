// {username} in a public reply, a private message or a step's message: the person's Instagram username, as "@name".
// Written "@{username}" it is the same. When Meta did not send the name, the placeholder goes, and with it the space or
// the comma that only made sense next to it: "Hola {username}, aquí tienes" becomes "Hola, aquí tienes", "Gracias,
// {username}." becomes "Gracias." and "{username} mira esto" becomes "mira esto". Nothing else in the text changes.
// The texts go to Meta as JSON and to the panel through the escaping template: a name is still only ever kept when it
// looks like an Instagram username.
export const USERNAME = "{username}";
// Instagram's usernames: letters, digits, dots and underscores, up to 30.
export const USERNAME_OK = /^[A-Za-z0-9._]{1,30}$/;
// What the placeholder may take once filled: "@" and the longest username.
export const USERNAME_ROOM = 31;

const ANY = /@?\{username\}/g;
// Before punctuation or the end of a line: the space (and a comma) before it goes too.
const BEFORE_MARK = /(?:[ \t]*,)?[ \t]*@?\{username\}(?=[ \t]*(?:[,.;:!?)]|$))/gm;
// Before a word: the space after it goes.
const BEFORE_WORD = /@?\{username\}[ \t]*/g;

export const hasUsername = (text) => String(text ?? "").includes(USERNAME);

// The text with the person's name in it, or without the placeholder when there is no name.
export function fillUsername(text, username) {
  const s = String(text ?? "");
  if (!s.includes(USERNAME)) return s;
  const name = typeof username === "string" ? username.replace(/^@/, "") : "";
  if (USERNAME_OK.test(name)) return s.replace(ANY, `@${name}`);
  return s.replace(BEFORE_MARK, "").replace(BEFORE_WORD, "");
}

// How many characters a text can take once filled, with the longest username: what the limits are checked against.
export const filledLength = (text) => [...String(text ?? "").replace(ANY, "@".padEnd(USERNAME_ROOM, "x"))].length;

// Filled, and still inside Instagram's limit (`bytes` of UTF-8, `chars` characters): with the name when it fits,
// without the placeholder when it does not.
export function fitUsername(text, username, { bytes = 1000, chars = Infinity } = {}) {
  const filled = fillUsername(text, username);
  if (Buffer.byteLength(filled, "utf8") <= bytes && [...filled].length <= chars) return filled;
  return fillUsername(text, null);
}

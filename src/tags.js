// Tags: how many an installation and a contact may have, and how long a name may be.
export const MAX_TAGS = 30;
export const MAX_CONTACT_TAGS = 10;
export const TAG_MAX = 32;
// The longest a tagged contact may be kept past its last message, whatever the setting says.
export const TAGGED_DAYS_MAX = 730;
// A tag name as it is kept: trimmed, spaces folded, in NFC. null when it is not one (empty, too long, control
// characters).
export const cleanTag = (v) => {
  const s = String(v ?? "").normalize("NFC").replace(/\s+/g, " ").trim();
  return s && [...s].length <= TAG_MAX && !/[\u0000-\u001f\u007f]/.test(s) ? s : null;
};

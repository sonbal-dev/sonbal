/** What to do about a missing key, in full: the AI may never have seen a key page. */
export const askKey = (id: string): string =>
  `secret_request("${id}") opens a page on the user's computer where they type the key. Tell the user which key is missing and offer that; once they have saved it, make this call again.`;

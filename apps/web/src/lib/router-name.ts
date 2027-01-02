// What a router can be called.
import { MAX_ROUTER_NAME_LENGTH, routerNameOf } from "@relayrunner/runner-order";

export const takenError = (name: string) => `There's already a router named ${name}.`;

/** What's wrong with a typed name, or null when it's fine or there isn't one yet. */
export const nameError = (text: string, taken: { name: string }[]) => {
  if (!text.trim()) return null;
  const name = routerNameOf(text);
  if (!name) return `Use lowercase letters, digits and hyphens, up to ${MAX_ROUTER_NAME_LENGTH}.`;
  return taken.some((each) => each.name === name) ? takenError(name) : null;
};

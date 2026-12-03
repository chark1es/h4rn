/**
 * Side-effect import for `main.tsx`: carries 1.x `h4rn.*` settings over to
 * their `rein.*` names before any other module reads one (ADR-066). It is the
 * first import so it runs before modules that read storage when they load.
 */
import { migrateLegacyStorage } from "./legacy";

migrateLegacyStorage();

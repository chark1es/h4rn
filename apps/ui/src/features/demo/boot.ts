/**
 * Side-effect import for `main.tsx`, before everything else: a demo switch
 * made on the last start is finished before any module reads storage
 * (ADR-069).
 */
import { settleDemoStorage } from "./demoMode";

settleDemoStorage();

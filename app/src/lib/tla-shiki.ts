import type { LanguageRegistration } from "shiki"
import config from "./grammars/cfg-grammar.json"
import pluscal from "./grammars/pluscal-grammar.json"
import tlaplus from "./grammars/tlaplus-grammar.json"

export const TLA_LANGUAGES: LanguageRegistration[] = [
  { ...config, name: "tlc", aliases: ["tlaplus_cfg"] },
  { ...pluscal, name: "pluscal" },
  { ...tlaplus, name: "tla", aliases: ["tlaplus", "tla+"] },
]

import type { ReactNode } from "react";
import type {
  AuthoredProps,
  ChildrenOf,
  VocabularyComponentName,
} from "@/lib/wiki/page/component-vocabulary";

type Children<C> = C extends "required"
  ? { children: ReactNode }
  : C extends "optional"
    ? { children?: ReactNode }
    : unknown;

/**
 * A vocabulary component's React props, derived from its one contract in
 * `component-vocabulary.ts`, so the renderer cannot accept a prop shape the
 * validation gate does not (ADR-0004).
 */
export type MdxProps<N extends VocabularyComponentName> = AuthoredProps<N> &
  Children<ChildrenOf<N>>;

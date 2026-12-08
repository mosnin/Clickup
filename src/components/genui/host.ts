import { createContext, useContext } from "react";

/** What a card may ask of the conversation it is in. Kept apart from the blocks so the eager entry stays tiny. */
export interface GenuiHost {
  /** Post `text` as the viewer, in the same channel (the composer's own `messages.create`). */
  send: (text: string) => Promise<void>;
  /** True while the program is still arriving: forms and buttons wait. */
  streaming: boolean;
}

export const GenuiHostContext = createContext<GenuiHost>({ send: async () => {}, streaming: false });
export const useGenuiHost = () => useContext(GenuiHostContext);

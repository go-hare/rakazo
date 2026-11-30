import { createContext } from "react";

/** Active space board's ticket prefix (e.g. "RAK", "DEV", "OPS") for auto-linking in chat. */
export const TicketPrefixContext = createContext<string>("RAK");

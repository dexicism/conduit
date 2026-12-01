import type { ParamField } from "../types";

/** Lead cards added to a message: the client's details from the sheet, laid out the same way every time. */
export const leadCardFields = (prefix = ""): ParamField[] => [
  {
    kind: "string",
    name: "leads",
    label: "Add these leads' details",
    aiFill: true,
    placeholder: "BA-0016, Mohan",
    description: "Lead IDs, names or phone numbers (comma or new line between them). Each one's details are added to the message as a card: phone, type, status, who has it, next follow-up, last contacted, newest note, place, meeting, quote, lost reason.",
  },
  ...(prefix
    ? ([
        { kind: "credential", name: `${prefix}Credential`, label: "Google account for lead details", app: "google" },
        { kind: "string", name: `${prefix}SpreadsheetId`, label: "Spreadsheet with the leads", placeholder: "Spreadsheet ID or URL" },
      ] as ParamField[])
    : []),
  { kind: "string", name: prefix ? `${prefix}Sheet` : "leadsSheet", label: "Leads tab", expression: false, placeholder: "Enquiries" },
  {
    kind: "string",
    name: "notLeads",
    label: "Never card these names",
    expression: false,
    placeholder: "Team members, e.g. Ravi, Anil",
    description: "A client named in bold in the text gets their card even without a marker; names here (the team) never do.",
  },
];

/** A pattern taken out of the text before it's sent, e.g. internal IDs. */
export const hideField = (): ParamField => ({
  kind: "string",
  name: "hidePattern",
  label: "Remove from the text",
  expression: false,
  placeholder: "\\(?BA-\\d{4}\\)?",
  description: "A pattern (regular expression) taken out of the text before sending, e.g. internal IDs.",
});

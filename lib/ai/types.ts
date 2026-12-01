/** Shapes shared by the AI assistant's server code and its chat panel. */

export type Cell = { text: string; href?: string };
export type Block =
  | { type: 'stats'; items: Array<{ label: string; value: string }> }
  | { type: 'table'; columns: string[]; rows: Cell[][] }
  | { type: 'list'; items: string[] };

export type Entity = { type: 'project' | 'task' | 'person'; id: string; label: string; href?: string };

/** What one tool returns: compact data for the model, and the facts the server shows the user. */
export interface ToolOutput {
  title: string;
  data: unknown;
  facts: Block[];
  calculated: string[];
  entities: Entity[];
}

/**
 * One answer, with its parts kept apart:
 *   facts         from the database (built by the server)
 *   calculated    figures the server derived from those facts
 *   analysis      the AI's interpretation (AI answers only)
 *   recommendations  next steps the AI suggests from the data (AI answers only)
 */
export interface AiAnswer {
  kind: 'direct' | 'model' | 'unavailable' | 'refused';
  title: string;
  facts: Block[];
  calculated: string[];
  analysis: string[];
  recommendations: string[];
  notice?: string;
  entities: Entity[];
}

export interface Question {
    questionId: string;
    question: string;
    header?: string;
    detail?: string;
    options: {
        id: string;
        label: string;
        description?: string;
    }[];
    multiSelect: boolean;
    freeTextAllowed: boolean;
}
export interface Interaction {
    id: string;
    kind: "agent.questions";
    version: 1;
    payload: {
        questions: Question[];
    };
    responseId: string | null;
}
export interface Response {
    responseId: string;
    interactionId: string;
    input: {
        answers: Record<string, {
            values: string[];
            text?: string;
        }>;
    };
}
export interface NativeRequest {
    questions: {
        id: string;
        question: string;
        header?: string;
        detail?: string;
        options?: {
            label: string;
            description?: string;
        }[];
        multiSelect?: boolean;
        intent?: unknown;
    }[];
    agent?: {
        session: {
            id: string;
        };
    };
    signal?: AbortSignal;
}
export interface NativeAnswer {
    answers: {
        id: string;
        selected: string[];
        custom?: string;
    }[];
}
export declare function question(native: NativeRequest): Interaction;
export declare function readResponse(message: Record<string, unknown>): Response;
export declare function answer(interaction: Interaction, response: Response): NativeAnswer;
interface Entry {
    taskId: string;
    contextId: string;
    correlationId: string;
    sequence: number;
    interactions: Interaction[];
    interaction?: Interaction;
    response?: Response;
    responses: Record<string, Response>;
    terminal: boolean;
    lastEvent?: Record<string, unknown>;
}
/** Durable dispatch identities and answers. Live Promise handles are never reconstructed. */
export declare class QuestionJournal {
    private readonly path;
    private entries;
    private dispatches;
    constructor(path: string);
    reserve(correlation: string, signature: string): {
        duplicate: boolean;
        event?: Record<string, unknown>;
    };
    rejection(taskId: string, contextId: string, correlationId: string, event: (task: string, context: string) => Record<string, unknown>): Record<string, unknown>;
    start(taskId: string, contextId: string, correlationId: string): void;
    waiting(taskId: string, interaction: Interaction): void;
    accept(taskId: string, response: Response): boolean;
    get(taskId: string): Entry;
    event(taskId: string, a2a: Record<string, unknown>, waiting: boolean, terminal: boolean): Record<string, unknown>;
    private save;
}
export {};

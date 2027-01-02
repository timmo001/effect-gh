/**
 * What `<RecordedOutput>` takes, and its Markdown form for each page's `.md`
 * and `llms.txt`: every recording in full, under its choices.
 */
export interface Recorded {
  /** Where the output came from, such as the version that made it. */
  source: string;
  /** The lists to pick from. `about` describes what an option stands for. */
  pickers: {
    label: string;
    options: { value: string; label: string; about?: string }[];
  }[];
  recordings: {
    /** One option's value from each picker, in their order. */
    pick: string[];
    /** The command or call that was made. */
    ran: string;
    output: string;
    /** Optional language for syntax highlighting and Markdown code fences. */
    lang?: string;
    /** How long it took when it was recorded. */
    ms?: number;
    note?: string;
  }[];
}

export const recordedMarkdown = ({ source, pickers, recordings }: Recorded) => {
  const chosen = (pick: string[]) =>
    pick.map((value, at) =>
      pickers[at]?.options.find((option) => option.value === value),
    );

  return [
    source,
    ...recordings.map(({ pick, ran, output, lang, ms, note }) => {
      const options = chosen(pick);

      return [
        `### ${options.map((option) => option?.label).join(", ")}`,
        ...options.flatMap((option) => option?.about ?? []),
        ms !== undefined ? `\`${ran}\`, ${ms} ms when recorded.` : `\`${ran}\``,
        note ?? "",
        `\`\`\`${lang ?? "text"}\n${output.trimEnd()}\n\`\`\``,
      ]
        .filter(Boolean)
        .join("\n\n");
    }),
  ].join("\n\n");
};

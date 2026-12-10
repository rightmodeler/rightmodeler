import { FsStore, setupStateKey, type JsonValue } from "@rightmodeler/core";

// Makes a store look like one whose traces 0.7.0 read: its ingest artifact has
// no reader, and the plan is built again from it on the next run.
export async function markReadByEarlierVersion(
  storeRoot: string,
): Promise<void> {
  const store = new FsStore(storeRoot);
  const entry = (await store.get(setupStateKey("project")))!;
  const state = JSON.parse(Buffer.from(entry.body).toString("utf8")) as {
    stages: Record<string, { outputKey: string }>;
  };
  const ingest = JSON.parse(
    Buffer.from(
      (await store.get(state.stages.ingest!.outputKey))!.body,
    ).toString("utf8"),
  ) as Record<string, JsonValue>;
  delete ingest.reader;
  const ingestKey = `${state.stages.ingest!.outputKey}.earlier`;
  await store.putImmutable(ingestKey, Buffer.from(JSON.stringify(ingest)));
  state.stages.ingest!.outputKey = ingestKey;
  delete state.stages.shortlist;
  if (
    !(await store.compareAndSwap(
      setupStateKey("project"),
      entry.version,
      Buffer.from(JSON.stringify(state)),
      entry.fenceToken,
    ))
  ) {
    throw new Error("The setup state changed while it was edited");
  }
}

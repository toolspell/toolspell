import * as Context from "effect/Context";
import * as Layer from "effect/Layer";
import type * as Stream from "effect/Stream";

/**
 * Keys that another writer changed in the platform's key-value store, such as another tab of the
 * same browser; this client's own writes are not among them. `null` means every key, as after
 * the store was cleared.
 */
export class KeyValueStoreChanges extends Context.Service<
  KeyValueStoreChanges,
  { readonly changes: Stream.Stream<string | null> }
>()("@toolspell/client-runtime/platform/storageChanges/KeyValueStoreChanges") {}

export const layer = (service: KeyValueStoreChanges["Service"]) =>
  Layer.succeed(KeyValueStoreChanges, KeyValueStoreChanges.of(service));

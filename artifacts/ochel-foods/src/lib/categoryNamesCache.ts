import { useEffect, useState } from "react";
import { categories } from "@/data/menuData";
import { supabase } from "./supabase";

export type CategoryNameMap = Record<string, string>;

export const CATEGORY_NAME_IDS = categories.map((category) => category.id);

const builtInCategoryNames = categories.reduce<CategoryNameMap>((names, category) => {
  names[category.id] = category.name;
  return names;
}, {});

let cachedCategoryNames: CategoryNameMap | null = null;
let fetchPromise: Promise<CategoryNameMap> | null = null;
let cacheVersion = 0;
const listeners = new Set<(names: CategoryNameMap) => void>();

function publishCategoryNames(names: CategoryNameMap) {
  listeners.forEach((listener) => listener(names));
}

export function getCategoryNames(): Promise<CategoryNameMap> {
  if (cachedCategoryNames) return Promise.resolve(cachedCategoryNames);
  if (fetchPromise) return fetchPromise;

  const requestVersion = cacheVersion;
  const pending = Promise.resolve(
    supabase.from("category_names").select("id, name")
  )
    .then(({ data, error }) => {
      if (requestVersion !== cacheVersion) return cachedCategoryNames ?? builtInCategoryNames;
      if (error) {
        console.error("[categoryNamesCache] Could not load category names:", error);
        cachedCategoryNames = { ...builtInCategoryNames };
      } else {
        const mergedNames = { ...builtInCategoryNames };
        (data ?? []).forEach((row: { id: string; name: string }) => {
          if (CATEGORY_NAME_IDS.includes(row.id) && row.name.trim()) {
            mergedNames[row.id] = row.name;
          }
        });
        cachedCategoryNames = mergedNames;
      }
      publishCategoryNames(cachedCategoryNames);
      return cachedCategoryNames;
    })
    .catch((error: unknown) => {
      if (requestVersion !== cacheVersion) return cachedCategoryNames ?? builtInCategoryNames;
      console.error("[categoryNamesCache] Could not load category names:", error);
      cachedCategoryNames = { ...builtInCategoryNames };
      publishCategoryNames(cachedCategoryNames);
      return cachedCategoryNames;
    })
    .finally(() => {
      if (requestVersion === cacheVersion) fetchPromise = null;
    });

  fetchPromise = pending;
  return pending;
}

export function updateCategoryNamesCache(names: CategoryNameMap): void {
  cacheVersion += 1;
  fetchPromise = null;
  cachedCategoryNames = { ...builtInCategoryNames, ...names };
  publishCategoryNames(cachedCategoryNames);
}

export function useCategoryNames(): CategoryNameMap {
  const [names, setNames] = useState<CategoryNameMap>(cachedCategoryNames ?? builtInCategoryNames);

  useEffect(() => {
    listeners.add(setNames);
    void getCategoryNames().then(setNames);
    return () => { listeners.delete(setNames); };
  }, []);

  return names;
}

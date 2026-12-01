import type { MetadataRoute } from "next";
import { robotsRules } from "./content/seo";

export default function robots(): MetadataRoute.Robots {
  return robotsRules();
}

import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const articles = defineCollection({
  loader: glob({ pattern: '**/*.md', base: './src/content/articles' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    pubDate: z.coerce.date(),
    tags: z.array(z.string()),
    trendKeyword: z.string(),
    trafficVolume: z.number(),
    heroImage: z.string().optional(),
    /** Copy written for X by the same model call as the article. */
    post: z.string().optional(),
    draft: z.boolean().optional(),
  }),
});

export const collections = { articles };

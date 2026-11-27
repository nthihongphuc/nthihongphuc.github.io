import { defineCollection, z } from 'astro:content';
import { glob } from 'astro/loaders';

const projects = defineCollection({
  loader: glob({ pattern: '**/*.mdx', base: './src/content/projects' }),
  schema: z.object({
    title: z.string(),
    repoName: z.string(),
    tagline: z.string(),
    summary: z.string(),
    order: z.number().int(),
    featured: z.boolean().default(true),
    status: z.enum(['Verified Live', 'CI Verified']).default('Verified Live'),
    engines: z.array(z.string()),
    categories: z.array(z.string()),
    stack: z.array(z.string()),
    testCount: z.number().int(),
    githubUrl: z.string().url(),
    ciBadgeUrl: z.string().url(),
    ciWorkflowUrl: z.string().url(),
    primaryMetric: z.object({
      value: z.string(),
      label: z.string(),
    }),
    verifiedMetrics: z.array(
      z.object({
        label: z.string(),
        value: z.string(),
        context: z.string(),
      })
    ),
    quickstart: z.array(z.string()),
  }),
});

const blog = defineCollection({
  loader: glob({ pattern: '**/*.mdx', base: './src/content/blog' }),
  schema: z.object({
    title: z.string(),
    description: z.string(),
    pubDate: z.coerce.date(),
    updatedDate: z.coerce.date().optional(),
    readingTime: z.string(),
    tags: z.array(z.string()),
    relatedRepo: z.string().optional(),
    draft: z.boolean().default(false),
  }),
});

export const collections = { projects, blog };

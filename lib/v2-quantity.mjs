import { z } from 'zod';

export const purchaseQuantity = z.string().regex(/^\d+(?:\.\d{1,2})?$/).refine(value => Number(value) > 0);

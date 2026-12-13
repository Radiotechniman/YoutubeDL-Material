/* istanbul ignore file */
/* tslint:disable */
/* eslint-disable */

import type { CategoryRule } from './CategoryRule';

export type Category = {
    name?: string;
    uid?: string;
    rules?: Array<CategoryRule>;
    /**
     * Overrides file output for downloaded files in category
     */
    custom_output?: string;
    /**
     * If true, hides this category and its files from default listings
     */
    hidden?: boolean;
};

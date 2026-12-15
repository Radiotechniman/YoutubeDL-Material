const fs = require('fs-extra');
const path = require('path');
const utils = require('./utils');
const logger = require('./logger');
const db_api = require('./db');
/*

Categories:

    Categories are a way to organize videos based on dynamic rules set by the user (or assigned manually).
    Categories are universal (so not per-user).
    
    Categories, besides rules, have an optional custom output and a `hidden` flag to hide the category
    and its files from default listings.

Rules:
    A category rule consists of a property, a comparison, and a value. For example, "uploader includes 'VEVO'"

    Rules are stored as an object with the above fields. In addition to those fields, it also has a preceding_operator, which
        is either OR or AND, and signifies whether the rule should be ANDed with the previous rules, or just ORed. For the first
        rule, this field is null.

    Ex. (title includes 'Rihanna' OR title includes 'Beyonce' AND uploader includes 'VEVO')

*/

function getRulePropertyValues(file_json, property, source_url = null) {
    if (!file_json || typeof file_json !== 'object') return [];

    const values = [];
    const addValue = (val) => {
        if (val === undefined || val === null) return;
        if (Array.isArray(val)) {
            for (const item of val) {
                if (item !== undefined && item !== null && String(item) !== '') {
                    values.push(String(item));
                }
            }
            if (val.length > 0) values.push(val.join(', '));
        } else {
            const str = String(val);
            if (str !== '') values.push(str);
        }
    };

    if (property === 'fulltitle' || property === 'title') {
        addValue(file_json['fulltitle']);
        addValue(file_json['title']);
    } else if (property === 'webpage_url' || property === 'url') {
        addValue(file_json['webpage_url']);
        addValue(file_json['original_url']);
        addValue(file_json['url']);
        addValue(source_url);
    } else if (property === '_filename' || property === 'filename') {
        addValue(file_json['_filename']);
        addValue(file_json['filename']);
        addValue(file_json['path']);
    } else {
        addValue(file_json[property]);
    }

    return [...new Set(values)];
}

async function categorize(file_jsons, source_url = null) {
    // to make the logic easier, let's assume the file metadata is an array
    if (!Array.isArray(file_jsons)) file_jsons = [file_jsons];

    let selected_category = null;
    const categories = await getCategories();
    if (!categories) {
        logger.warn('Categories could not be found.');
        return null;
    }

    for (const file_json of file_jsons) {
        for (const category of categories) {
            const rules = category['rules'];
            if (!Array.isArray(rules) || rules.length === 0) continue;

            // if rules for current category apply, then that is the selected category
            if (applyCategoryRules(file_json, rules, category['name'], source_url)) {
                selected_category = category;
                logger.verbose(`Selected category ${category['name']} for ${file_json['webpage_url'] || source_url || file_json['title']}`);
                return selected_category;
            }
        }
    }

    return selected_category;
}

async function getCategories() {
    const categories = await db_api.getRecords('categories');
    return categories ? categories : null;
}

async function resolveCategory(category_ref) {
    if (!category_ref) return null;
    const categories = await getCategories();
    if (!categories || categories.length === 0) return null;

    if (typeof category_ref === 'object') {
        if (category_ref.uid) {
            const by_uid = categories.find(c => c.uid === category_ref.uid);
            if (by_uid) return by_uid;
        }
        if (category_ref.name) {
            const lower = String(category_ref.name).trim().toLowerCase();
            const by_name = categories.find(c => c.name && c.name.toLowerCase() === lower);
            if (by_name) return by_name;
        }
        return null;
    }

    const ref_str = String(category_ref).trim();
    if (!ref_str) return null;

    const by_uid = categories.find(c => c.uid === ref_str);
    if (by_uid) return by_uid;

    const lower = ref_str.toLowerCase();
    const by_name = categories.find(c => c.name && c.name.toLowerCase() === lower);
    return by_name || null;
}

async function getHiddenCategoryUIDs() {
    const categories = await getCategories();
    if (!categories) return new Set();
    return new Set(categories.filter(c => !!c['hidden']).map(c => c['uid']));
}

async function getCategoriesAsPlaylists(include_hidden = false, hidden_only = false) {
    const categories_as_playlists = [];
    const available_categories = await getCategories();
    if (available_categories) {
        for (let category of available_categories) {
            if (hidden_only) {
                if (!category['hidden']) continue;
            } else if (!include_hidden && category['hidden']) {
                continue;
            }
            const files_that_match = await db_api.getRecords('files', {'category.uid': category['uid']});
            if (files_that_match && files_that_match.length > 0) {
                const playlist_category = Object.assign({}, category);
                playlist_category['thumbnailURL'] = files_that_match[0].thumbnailURL;
                playlist_category['thumbnailPath'] = files_that_match[0].thumbnailPath;
                playlist_category['duration'] = files_that_match.reduce((a, b) => a + utils.durationStringToNumber(b.duration), 0);
                playlist_category['id'] = category['uid'];
                playlist_category['auto'] = true;
                categories_as_playlists.push(playlist_category);
            }
        }
    }
    return categories_as_playlists;
}

async function recategorizeFile(file_uid) {
    if (!file_uid) return { success: false, error: 'Missing file uid' };
    const file_obj = await db_api.getRecord('files', {uid: file_uid});
    if (!file_obj) return { success: false, error: 'File could not be found' };

    let info_json = null;
    if (file_obj.path) {
        const basePath = path.isAbsolute(file_obj.path) ? file_obj.path : path.join(__dirname, file_obj.path);
        const candidates = [
            `${basePath}.info.json`,
            `${utils.removeFileExtension(basePath)}.info.json`
        ];
        for (const candidate of candidates) {
            if (await fs.pathExists(candidate)) {
                try {
                    info_json = await fs.readJSON(candidate);
                    break;
                } catch (e) {
                    logger.warn(`Failed to read info JSON ${candidate} during recategorize: ${e.message}`);
                }
            }
        }
    }

    const metadata = Object.assign({}, info_json || {}, {
        title: file_obj.title || (info_json && info_json.title),
        fulltitle: (info_json && info_json.fulltitle) || file_obj.title,
        url: file_obj.url || (info_json && info_json.webpage_url),
        webpage_url: (info_json && info_json.webpage_url) || file_obj.url,
        uploader: file_obj.uploader || (info_json && info_json.uploader),
        path: file_obj.path,
        _filename: (info_json && info_json._filename) || file_obj.path
    });

    const matched_category = await categorize([metadata], file_obj.url || metadata.webpage_url);
    const new_category = matched_category ? { uid: matched_category.uid, name: matched_category.name } : null;

    await db_api.updateRecord('files', {uid: file_uid}, {category: new_category});

    return {
        success: true,
        category: new_category
    };
}

function applyCategoryRules(file_json, rules, category_name, source_url = null) {
    if (!Array.isArray(rules) || rules.length === 0) return false;

    let rules_apply = false;
    for (let i = 0; i < rules.length; i++) {
        const rule = rules[i];
        let rule_applies = false;

        let preceding_operator = rule['preceding_operator'];
        const values = getRulePropertyValues(file_json, rule['property'], source_url);
        const rule_value = rule['value'] !== undefined && rule['value'] !== null ? String(rule['value']) : '';
        const rule_value_lower = rule_value.toLowerCase();

        switch (rule['comparator']) {
            case 'includes':
                rule_applies = values.some(v => v.toLowerCase().includes(rule_value_lower));
                break;
            case 'not_includes':
                rule_applies = values.every(v => !v.toLowerCase().includes(rule_value_lower));
                break;
            case 'equals':
                rule_applies = values.some(v => v === rule_value);
                break;
            case 'not_equals':
                rule_applies = values.every(v => v !== rule_value);
                break;
            case 'regex':
                try {
                    const re = new RegExp(rule_value, 'i');
                    rule_applies = values.some(v => re.test(v));
                } catch (e) {
                    logger.warn(`Invalid regex '${rule_value}' used for category ${category_name}: ${e.message}`);
                    rule_applies = false;
                }
                break;
            case 'not_regex':
                try {
                    const re = new RegExp(rule_value, 'i');
                    rule_applies = values.every(v => !re.test(v));
                } catch (e) {
                    logger.warn(`Invalid regex '${rule_value}' used for category ${category_name}: ${e.message}`);
                    rule_applies = false;
                }
                break;
            default:
                logger.warn(`Invalid comparison '${rule['comparator']}' used for category ${category_name}`);
                break;
        }

        // OR the first rule with rules_apply, which will be initially false
        if (i === 0) preceding_operator = 'or';

        // update rules_apply based on current rule
        if (preceding_operator === 'or')
            rules_apply = rules_apply || rule_applies;
        else
            rules_apply = rules_apply && rule_applies;
    }

    return rules_apply;
}

module.exports = {
    categorize: categorize,
    getCategories: getCategories,
    getCategoriesAsPlaylists: getCategoriesAsPlaylists,
    resolveCategory: resolveCategory,
    getHiddenCategoryUIDs: getHiddenCategoryUIDs,
    applyCategoryRules: applyCategoryRules,
    recategorizeFile: recategorizeFile
};

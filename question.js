// ==UserScript==
// @name         自动填写
// @namespace    http://tampermonkey.net/
// @version      2.3.0
// @description  记录手填问卷答案，按题回填，支持本地备份与恢复
// @author       You
// @match        https://usermgt.betaclub.huawei.com/*
// @run-at       document-idle
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_addValueChangeListener
// @grant        GM_listValues
// @grant        GM_registerMenuCommand
// @grant        GM_download
// @grant        GM_info
// ==/UserScript==

(function () {
    'use strict';

    const QUESTION = '.ques-all';
    const TEXT_FIELD = 'textarea, input[type="text"], input:not([type]), input[type="number"]';
    const QUESTION_CONTROL = 'input:not([type="hidden"], [type="button"], [type="submit"], [type="reset"], [type="image"]), ' +
        'textarea, select, .sortnum, ' +
        '[role="radio"], [role="checkbox"], [role="combobox"], [contenteditable="true"]';
    const QUESTION_SETTLE_TIME = 1500;
    const MULTI_SELECT = '.el-select .el-select__tags';
    const origin = location.origin;
    const pending = new Map();
    let panel;
    let activeQuestion;
    let selectEditing;
    let running = false;
    let stopped = false;

    const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
    const normalize = text => text.normalize('NFC').replace(/\s+/g, ' ').trim();
    const visible = element => element?.isConnected && element.getClientRects().length > 0 &&
        getComputedStyle(element).visibility === 'visible';
    const enabled = element => !element.matches(':disabled, [readonly]') &&
        !element.closest('.is-disabled');
    const unique = names => names.every(Boolean) && new Set(names).size === names.length;
    const orderById = (first, second) => first.id < second.id ? -1 : Number(first.id > second.id);
    const titleText = text => normalize(text)
        .replace(/^(?:第\s*[0-9０-９]+\s*题\s*[.、:：．]?\s*|[0-9０-９]+\s*[.、．)）](?![0-9０-９])\s*)/, '');

    function ownedElements(root, selector, question = root) {
        return Array.from(root.querySelectorAll(selector)).filter(node => node.closest(QUESTION) === question);
    }

    function labelText(element, omitted = '') {
        if (!element) return '';
        const selector = omitted ? QUESTION + ', ' + omitted : QUESTION;
        if (!element.querySelector(selector)) return normalize(element.textContent);
        const copy = element.cloneNode(true);
        copy.querySelectorAll(selector).forEach(node => node.remove());
        return normalize(copy.textContent);
    }

    function getTitle(element) {
        for (const selector of ['.original_subject', '.el-form-item__label', 'legend']) {
            for (const label of ownedElements(element, selector)) {
                const title = titleText(labelText(label, '.questionType, input, textarea'));
                if (title) return title;
            }
        }
        return '';
    }

    function getType(question) {
        const label = ownedElements(question, '.questionType')[0]?.textContent || '';
        if (label.includes('矩阵单选')) return 'matrix';
        if (label.includes('矩阵')) return '';
        if (ownedElements(question, MULTI_SELECT).length) return 'multiselect';
        if (label.includes('排序')) return 'sort';
        if (label.includes('多选')) return 'checkbox';
        if (label.includes('单选')) return 'radio';
        if (label.includes('填空')) return 'fill';
        if (ownedElements(question, 'table.table-ques').length) return 'matrix';
        if (ownedElements(question, '.sortnum').length) return 'sort';
        if (ownedElements(question, '.el-radio-group').length) return 'radio';
        if (ownedElements(question, '.el-checkbox-group').length) return 'checkbox';
        const choices = ownedElements(question, 'input[type="radio"], input[type="checkbox"]');
        if (choices.length) {
            if (choices.every(control => control.type === 'checkbox')) return 'checkbox';
            if (choices.every(control => control.type === 'radio') &&
                new Set(choices.map(control => control.name)).size === 1) return 'radio';
            return '';
        }
        if (ownedElements(question, TEXT_FIELD).some(field => !field.closest('.optionblank'))) return 'fill';
        return '';
    }

    function associatedLabel(control) {
        const question = control.closest(QUESTION);
        const labels = [control.closest('label'), ...Array.from(control.labels || [])];
        return labels.find(label => label && (!label.closest(QUESTION) || label.closest(QUESTION) === question));
    }

    function optionLabel(control) {
        const label = associatedLabel(control);
        if (!label) return '';
        const source = ownedElements(label, '.el-radio__label, .el-checkbox__label', control.closest(QUESTION))[0];
        return labelText(source || label, '.optionblank, input, textarea');
    }

    function optionId(control) {
        return optionLabel(control) || normalize(control.getAttribute('value') || '');
    }

    function choiceFields(question, type) {
        return ownedElements(question, 'input[type="' + type + '"]')
            .filter(control => visible(associatedLabel(control) || control))
            .map(control => ({ id: optionId(control), control })).sort(orderById);
    }

    function matrixRows(question) {
        const table = ownedElements(question, 'table.table-ques')[0];
        const rows = Array.from(table?.rows || [], row => ({
            row,
            controls: ownedElements(row, 'input[type="radio"]', question)
                .filter(control => control.closest('tr') === row)
        }));
        const header = rows.find(({ controls }) => !controls.length)?.row;
        return rows.filter(({ row, controls }) => visible(row) && controls.length).map(({ row, controls }) => {
            const headers = header?.cells.length === row.cells.length &&
                Array.from(header.cells).every(cell => cell.colSpan === 1 && cell.rowSpan === 1)
                ? Array.from(header.cells, cell => labelText(cell)) : [];
            const options = controls.map(control => {
                const cell = control.closest('td, th');
                const column = cell?.parentElement === row ? headers[cell.cellIndex] : '';
                return { id: column || optionId(control), control };
            }).sort(orderById);
            return { id: labelText(row.cells[0]), options };
        }).sort(orderById);
    }

    function sortFields(question) {
        return ownedElements(question, '.sortnum').filter(visible).map(control => {
            const container = control.closest('.el-col > div[style*="display: flex"]');
            const label = container && ownedElements(container, 'div[style*="color: rgb(96, 98, 102)"]', question)[0];
            return { id: labelText(label), control };
        }).sort(orderById);
    }

    function selectTags(select) {
        return Array.from(select.querySelectorAll('.el-select__tags .el-select__tags-text'))
            .map(text => ({ id: normalize(text.textContent), tag: text.closest('.el-tag') }))
            .filter(option => option.id)
            .sort(orderById);
    }

    function selectControls(question) {
        return ownedElements(question, '.el-select')
            .filter(select => ownedElements(select, MULTI_SELECT, question).length && visible(select))
            .map((control, index) => ({ id: '#' + (index + 1), control }));
    }

    function describe(element) {
        if (!visible(element)) return null;
        const title = getTitle(element);
        const type = getType(element);
        if (!title || !type) return null;

        let fields;
        let layout;
        if (type === 'matrix') {
            fields = matrixRows(element);
            if (fields.some(row => !unique(row.options.map(option => option.id)))) return null;
            layout = fields.map(row => [row.id, row.options.map(option => option.id)]);
        } else if (type === 'fill') {
            fields = ownedElements(element, TEXT_FIELD).filter(visible);
            layout = fields.map(field => [
                field.type,
                normalize(field.getAttribute('aria-label') || labelText(associatedLabel(field))),
                normalize(field.placeholder || '')
            ]);
        } else if (type === 'multiselect') {
            fields = selectControls(element);
            layout = fields.map(field => field.id);
        } else {
            fields = type === 'sort' ? sortFields(element) : choiceFields(element, type);
            layout = fields.map(field => field.id);
        }

        if (fields.length === 0 || (type !== 'fill' &&
            !unique(fields.map(field => field.id)))) return null;
        return { element, type, title, fields, key: JSON.stringify([origin, type, title, layout]) };
    }

    function optionBlank(question, control) {
        const column = control.closest('.el-col');
        if (column?.closest(QUESTION) !== question) return null;
        const blanks = ownedElements(column, '.optionblank input, .optionblank textarea', question);
        const textFields = blanks.filter(field => field.matches(TEXT_FIELD) && visible(field));
        const choices = ownedElements(column, 'input[type="' + control.type + '"]', question);
        return choices.length === 1 && textFields.length === 1 ? textFields[0] : null;
    }

    function rankOf(control) {
        const text = normalize(control.textContent);
        if (!text || text === '0' || /^[-–—]$/.test(text)) return 0;
        if (!/^[1-9]\d*$/.test(text)) return NaN;
        return Number(text);
    }

    function snapshotSelect(element) {
        return selectControls(element).flatMap(({ control }) => selectTags(control).map(option => option.id));
    }

    function snapshot(question) {
        const { element, fields, type } = question;
        if (type === 'fill') return fields.map(field => field.value);
        if (type === 'matrix') {
            return fields.map(row => row.options.find(option => option.control.checked)?.id || '');
        }
        if (type === 'sort') {
            const ranked = fields.map(field => ({ id: field.id, rank: rankOf(field.control) }));
            if (ranked.some(field => !Number.isSafeInteger(field.rank))) return null;
            const selected = ranked.filter(field => field.rank).sort((a, b) => a.rank - b.rank);
            if (selected.some((field, index) => field.rank !== index + 1)) return null;
            return selected.map(field => field.id);
        }
        if (type === 'multiselect') return snapshotSelect(question.element);
        return fields.filter(field => field.control.checked).map(({ id, control }) =>
            [id, optionBlank(element, control)?.value || '']);
    }

    function isAnswerValid(key, answer) {
        if (typeof key !== 'string' || !Array.isArray(answer)) return false;
        let signature;
        try {
            signature = JSON.parse(key);
            if (!Array.isArray(signature) || signature.length !== 4 || JSON.stringify(signature) !== key) {
                return false;
            }
            if (!isSiteOrigin(signature[0])) return false;
        } catch {
            return false;
        }
        const [, type, title, layout] = signature;
        const strings = values => Array.isArray(values) && values.every(value => typeof value === 'string');
        const identities = values => strings(values) && values.length > 0 && unique(values);
        if (typeof title !== 'string' || !title || !Array.isArray(layout) || !layout.length) return false;

        switch (type) {
            case 'fill':
                return layout.every(field => strings(field) && field.length === 3 &&
                    ['text', 'textarea', 'number'].includes(field[0])) &&
                    answer.length === layout.length && strings(answer);
            case 'matrix':
                return layout.every(row => Array.isArray(row) && row.length === 2 &&
                    typeof row[0] === 'string' && identities(row[1])) &&
                    unique(layout.map(row => row[0])) && answer.length === layout.length &&
                    answer.every((value, index) => value === '' || layout[index][1].includes(value));
            case 'sort':
                return identities(layout) && strings(answer) && unique(answer) &&
                    answer.every(value => layout.includes(value));
            case 'multiselect':
                return identities(layout) && strings(answer) && answer.length <= layout.length &&
                    unique(answer) && answer.every(value => value !== '');
            case 'radio':
            case 'checkbox':
                return identities(layout) && (type !== 'radio' || answer.length <= 1) &&
                    answer.every(pair => strings(pair) && pair.length === 2 && layout.includes(pair[0])) &&
                    unique(answer.map(pair => pair[0]));
            default:
                return false;
        }
    }

    function populated(answer) {
        return answer?.some(value => typeof value !== 'string' || value.trim() !== '') || false;
    }

    function visibleQuestions() {
        return Array.from(document.querySelectorAll(QUESTION), describe).filter(Boolean);
    }

    function questionCounts(questions) {
        const counts = new Map();
        for (const { key } of questions) counts.set(key, (counts.get(key) || 0) + 1);
        return counts;
    }

    function clearStatus(target) {
        clearTimeout(target.statusTimer);
        target.status.textContent = '';
        target.dismiss.hidden = true;
        delete target.feedback.dataset.kind;
    }

    function setStatus(message, kind = 'notice', duration = 0) {
        if (!panel?.host.isConnected) return false;
        const target = panel;
        const current = target.feedback.dataset.kind;
        if (kind === 'quiet' && (current === 'warning' || current === 'error' ||
            current === 'notice' || current === 'progress')) return true;

        clearTimeout(target.statusTimer);
        target.feedback.dataset.kind = kind;
        if (target.status.textContent !== message) target.status.textContent = message;
        target.dismiss.hidden = Boolean(duration) || kind === 'progress';
        if (duration) target.statusTimer = setTimeout(() => clearStatus(target), duration);
        return true;
    }

    function persistEdit(element) {
        const edit = pending.get(element);
        if (!edit) return;
        clearTimeout(edit.timer);
        pending.delete(element);
        if (!isRecording()) return;
        const current = describe(element);
        const answer = (current?.key === edit.key ? snapshot(current) : null) ?? edit.answer;
        if (answer === null) return;
        try {
            if (saveAnswer(edit.key, answer)) setStatus('已记录', 'quiet', 2200);
        } catch {
            setStatus('保存失败，请检查油猴存储。', 'error');
        }
    }

    function recordSelectEdit(element) {
        const question = describe(element);
        if (!question || question.type !== 'multiselect') return;
        const duplicate = Array.from(document.querySelectorAll(QUESTION)).some(other =>
            other !== element && visible(other) && getTitle(other) === question.title &&
            describe(other)?.key === question.key);
        if (duplicate) return;
        const previous = pending.get(element);
        if (previous) clearTimeout(previous.timer);
        const edit = { key: question.key, answer: snapshot(question) };
        edit.timer = setTimeout(() => persistEdit(element), 250);
        pending.set(element, edit);
    }

    function recordSelectClick(event) {
        if (!event.isTrusted || !(event.target instanceof Element)) return;
        const target = event.target;
        if (!isRecording() || running) return;
        const select = target.closest('.el-select');
        if (select?.closest(QUESTION) &&
            ownedElements(select, MULTI_SELECT, select.closest(QUESTION)).length) {
            selectEditing = select.closest(QUESTION);
        }
        const dropdownItem = target.closest('.el-select-dropdown__item');
        const tagClose = target.closest('.el-tag__close');
        if ((dropdownItem || tagClose) && selectEditing?.isConnected &&
            ownedElements(selectEditing, MULTI_SELECT).length) {
            recordSelectEdit(selectEditing);
        }
    }

    function record(event) {
        if (!event.isTrusted || !(event.target instanceof Element)) return;
        const target = event.target;
        const element = target.closest(QUESTION);
        if (!element || (activeQuestion === element && !stopped)) return;
        if (event.type === 'click' ? !target.closest('.sortnum') :
            !target.matches(TEXT_FIELD + ', input[type="radio"], input[type="checkbox"]')) return;
        if (!isRecording()) return;
        const question = describe(element);
        if (!question) return;
        const control = event.type === 'click' ? target.closest('.sortnum') : target;
        const fields = question.type === 'matrix' ? question.fields.flatMap(row => row.options) : question.fields;
        const isChoice = question.type === 'radio' || question.type === 'checkbox';
        if (!fields.some(field => field === control || field.control === control ||
            (isChoice && field.control.checked && optionBlank(element, field.control) === control))) return;
        const duplicate = Array.from(document.querySelectorAll(QUESTION)).some(other =>
            other !== element && visible(other) && getTitle(other) === question.title &&
            describe(other)?.key === question.key);
        if (duplicate) return;
        const previous = pending.get(element);
        if (previous?.key !== question.key) persistEdit(element);
        else clearTimeout(previous.timer);
        const edit = { key: question.key, answer: snapshot(question) };
        const delay = event.type === 'input' || target.matches(TEXT_FIELD) ? 160 : 0;
        edit.timer = setTimeout(() => persistEdit(element), delay);
        pending.set(element, edit);
    }

    function flushEdits() {
        for (const element of pending.keys()) persistEdit(element);
        if (selectEditing?.isConnected) persistEdit(selectEditing);
    }

    function setText(control, value) {
        const prototype = control instanceof HTMLTextAreaElement
            ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
        Object.getOwnPropertyDescriptor(prototype, 'value').set.call(control, value);
        control.dispatchEvent(new Event('input', { bubbles: true }));
        if (control.isConnected) control.dispatchEvent(new Event('change', { bubbles: true }));
    }

    function hasCurrentAnswer(question, answer = snapshot(question)) {
        if (answer === null || answer.some(value => value !== '')) return true;
        return (question.type === 'radio' || question.type === 'checkbox') &&
            question.fields.some(field => optionBlank(question.element, field.control)?.value);
    }

    function unnumberedTextKey(key) {
        const [site, type, title, layout] = JSON.parse(key);
        if (type !== 'fill') return undefined;
        // An associated label can repeat the entire question, including its display number.
        const fields = layout.map(([inputType, label, placeholder]) =>
            [inputType, titleText(label) === title ? title : label, placeholder]);
        return JSON.stringify([site, type, title, fields]);
    }

    function indexTextAnswers(records) {
        const index = new Map();
        for (const { key, answer } of records) {
            const signature = unnumberedTextKey(key);
            if (!signature) continue;
            if (!index.has(signature)) {
                index.set(signature, answer);
            } else if (JSON.stringify(index.get(signature)) !== JSON.stringify(answer)) {
                index.set(signature, undefined);
            }
        }
        return index;
    }

    function reportSkippedQuestions(records, attempted) {
        const elements = Array.from(document.querySelectorAll(QUESTION)).filter(element =>
            visible(element) && ownedElements(element, QUESTION_CONTROL + ', .questionType').length);
        const questions = elements.map(describe);
        const counts = questionCounts(questions.filter(Boolean));
        const storedKeys = new Set();
        const byTitle = new Map();
        let recordsForSite = 0;
        for (const { key } of records) {
            const [site, type, title] = JSON.parse(key);
            if (site === origin) recordsForSite++;
            storedKeys.add(key);
            if (!byTitle.has(title)) byTitle.set(title, []);
            byTitle.get(title).push({ site, type, key });
        }

        const details = elements.map((element, index) => {
            const question = questions[index];
            const title = question?.title || getTitle(element);
            const type = question?.type || getType(element);
            const related = byTitle.get(title) || [];
            const sameType = related.filter(item => item.site === origin && item.type === type);
            let reason;
            if (!question) {
                reason = title ? '题目结构无法识别' : '题干无法识别';
            } else if (counts.get(question.key) > 1) {
                reason = '页面有重复题目，无法唯一匹配';
            } else {
                const current = snapshot(question);
                if (current === null) reason = '页面答案状态无法识别';
                else if (hasCurrentAnswer(question, current)) reason = '题目已有内容';
                else if (storedKeys.has(question.key)) reason = '页面状态已变化，请再试一次';
                else if (sameType.length) {
                    reason = '题目选项或输入框结构与备份不同';
                } else if (related.some(item => item.site === origin)) {
                    reason = '题型与备份不同';
                } else if (related.some(item => item.type === type)) {
                    reason = '答案记录属于其他站点';
                } else {
                    reason = '题目没有匹配的本地答案';
                }
            }
            let optionDifferences;
            if (reason === '题目选项或输入框结构与备份不同' && ['radio', 'checkbox', 'sort'].includes(type)) {
                const pageOptions = JSON.parse(question.key)[3];
                optionDifferences = sameType.slice(0, 3).map(({ key }) => {
                    const backupOptions = JSON.parse(key)[3];
                    return {
                        onlyOnPage: pageOptions.filter(option => !backupOptions.includes(option)),
                        onlyInBackup: backupOptions.filter(option => !pageOptions.includes(option))
                    };
                });
            }
            return {
                question: title || '（题干未识别）',
                visibleQuestionNumber: index + 1,
                type,
                reason,
                key: question?.key,
                relatedKeys: (sameType.length ? sameType : related).slice(0, 3).map(item => item.key),
                optionDifferences,
                controlTypes: question ? undefined : [...new Set(ownedElements(element, QUESTION_CONTROL).map(control =>
                    control.matches('input') ? 'input:' + control.type :
                        (control.getAttribute('role') || control.localName)))]
            };
        });

        if (attempted) {
            const skipped = details.filter(item => !attempted.has(item.key) &&
                item.reason !== '题目已有内容' && (!item.key || item.relatedKeys.length));
            if (skipped.length) {
                console.warn('[问卷助手] 部分题目没有回填', { site: origin, details: skipped });
            }
            return;
        }

        const related = details.filter(item => item.relatedKeys.length);
        const reasons = [...new Set((related.length ? related : details).map(item => item.reason))];
        let message;
        if (!elements.length) message = '当前页面没有可见题目';
        else if (!records.length) message = '本地没有可用答案，请先导入备份';
        else if (reasons.length === 1) [message] = reasons;
        else message = '当前题目没有可回填的答案';
        console.warn('[问卷助手] 没有回填：%s', message, {
            site: origin,
            savedRecords: records.length,
            recordsForSite,
            details
        });
        return message + '。见 Console。';
    }

    function dropdownFor(select) {
        const dropdowns = Array.from(document.querySelectorAll('.el-select-dropdown')).filter(visible);
        if (dropdowns.length <= 1) return dropdowns[0];
        const rect = select.getBoundingClientRect();
        let best;
        let bestDistance = Infinity;
        for (const dropdown of dropdowns) {
            const distance = Math.abs(dropdown.getBoundingClientRect().top - rect.bottom);
            if (distance < bestDistance) {
                bestDistance = distance;
                best = dropdown;
            }
        }
        return best;
    }

    function closeDropdown(select) {
        select.querySelector('input.el-input__inner')?.click();
    }

    async function applySelectAnswer(question, answer) {
        const { element, key } = question;
        const selects = selectControls(element).map(({ control }) => control);
        if (!selects.length) return { stage: '准备控件', reason: '找不到目标控件' };
        // el-select 的输入框天然 readonly，这里只检查组件是否被禁用。
        for (const select of selects) {
            if (!visible(select) || select.matches('.is-disabled') ||
                Boolean(select.querySelector('.el-input.is-disabled'))) {
                return { stage: '准备控件', reason: '目标控件被禁用或只读' };
            }
        }
        let remaining = answer.slice();
        for (const [index, select] of selects.entries()) {
            if (stopped) return { reason: '已停止' };
            const atStep = (stage, reason) => ({ stage, reason, step: index + 1 });
            const input = select.querySelector('input.el-input__inner');
            input.click();
            await wait(150);
            if (stopped) return { reason: '已停止' };
            const dropdown = dropdownFor(select);
            if (!dropdown) return atStep('打开下拉', '下拉选项面板未出现');
            for (const id of remaining) {
                if (selectTags(select).some(tag => tag.id === id)) continue;
                if (stopped) return { reason: '已停止' };
                const item = Array.from(dropdown.querySelectorAll('.el-select-dropdown__item'))
                    .filter(visible)
                    .find(option => normalize(option.textContent) === id);
                if (!item) continue;
                item.click();
                await wait(80);
            }
            closeDropdown(select);
            await wait(120);
        }
        remaining = remaining.filter(id => !selectTags(element).some(tag => tag.id === id));
        if (remaining.length) return { stage: '校验结果', reason: '部分选项回填后未生效' };
        const current = describe(element);
        if (current?.key !== key) return { stage: '校验结果', reason: '回填后题目不可见或控件结构已变化' };
        if (JSON.stringify(snapshot(current)) !== JSON.stringify(answer)) {
            return { stage: '校验结果', reason: '页面实际状态与回填记录不一致' };
        }
        return null;
    }

    async function applyAnswer(question, answer) {
        const { element, type, key } = question;
        if (type === 'multiselect') return applySelectAnswer(question, answer);
        let steps;
        switch (type) {
            case 'fill':
                steps = answer.flatMap((text, index) => text ? [{ index, text }] : []);
                break;
            case 'matrix':
                steps = answer.flatMap((id, index) => id ? [{ index, id }] : []);
                break;
            case 'sort':
                steps = answer.map(id => ({ id }));
                break;
            default:
                steps = answer.map(([id, blank]) => ({ id, blank }));
        }

        function target(fields, step) {
            if (type === 'fill') return fields[step.index];
            const options = type === 'matrix' ? fields[step.index].options : fields;
            return options.find(option => option.id === step.id)?.control;
        }

        function liveTarget(step) {
            const current = describe(element);
            return current?.key === key ? target(current.fields, step) : null;
        }

        for (const [index, step] of steps.entries()) {
            const control = target(question.fields, step);
            if (!control || !enabled(control)) {
                return {
                    stage: '准备控件',
                    step: index + 1,
                    reason: control ? '目标控件被禁用或只读' : '找不到目标控件'
                };
            }
        }

        for (const [index, step] of steps.entries()) {
            if (stopped) return { reason: '已停止' };
            const atStep = (stage, reason) => ({ stage, reason, step: index + 1 });
            const control = liveTarget(step);
            if (!control) return atStep('回填控件', '题目结构已变化或目标控件已移除');
            if (!enabled(control)) return atStep('回填控件', '目标控件被禁用或只读');

            if (step.text !== undefined) {
                if (control.value) return atStep('填写文本', '目标控件已有内容');
                setText(control, step.text);
            } else if (type === 'sort') {
                const action = control.closest('a[href], button, input');
                if (rankOf(control) !== 0) return atStep('点击排序', '目标已有排序编号或编号无法读取');
                if (action?.matches('a[href]') || (action?.form && ['submit', 'image'].includes(action.type))) {
                    return atStep('点击排序', '控件可能触发跳转或提交');
                }
                control.click();
                await wait(100);
                const updated = liveTarget(step);
                if (!updated) return atStep('检查排序', '点击后题目或排序控件发生变化');
                if (rankOf(updated) !== index + 1) return atStep('检查排序', '点击后排序编号没有按预期更新');
            } else if (!control.checked) {
                control.click();
            }

            if (step.blank) {
                const getBlank = () => {
                    const choice = liveTarget(step);
                    return choice?.checked ? optionBlank(element, choice) : null;
                };
                let field = getBlank();
                for (let attempt = 0; !field && !stopped && attempt < 8; attempt++) {
                    await wait(60);
                    field = getBlank();
                }
                if (stopped) return { reason: '已停止' };
                if (!field) return atStep('填写补充文本', '选项未选中或补充输入框未出现');
                if (!enabled(field)) return atStep('填写补充文本', '补充输入框被禁用或只读');
                if (field.value && field.value !== step.blank) return atStep('填写补充文本', '补充输入框已有不同内容');
                if (field.value !== step.blank) setText(field, step.blank);
            }
            await wait(45);
        }
        const current = describe(element);
        if (current?.key !== key) return { stage: '校验结果', reason: '回填后题目不可见或控件结构已变化' };
        if (JSON.stringify(snapshot(current)) !== JSON.stringify(answer)) {
            return { stage: '校验结果', reason: '页面实际状态与回填记录不一致' };
        }
        return null;
    }

    async function fill() {
        if (running) return;
        flushEdits();
        running = true;
        stopped = false;
        const focusStop = panel.host.shadowRoot.activeElement === panel.fill;
        panel.toggleBackup(false);
        panel.stop.hidden = false;
        panel.fill.disabled = true;
        if (focusStop) panel.stop.focus({ preventScroll: true });
        setStatus('正在填写…', 'progress');
        const attempted = new Set();
        const answers = new Map();
        let filled = 0;
        let failed = 0;
        let records;
        let textAnswers;
        try {
            let settleUntil = performance.now() + QUESTION_SETTLE_TIME;
            while (!stopped) {
                const questions = visibleQuestions();
                const counts = questionCounts(questions);
                let next;
                for (const question of questions) {
                    if (attempted.has(question.key) || counts.get(question.key) !== 1) continue;
                    if (!answers.has(question.key)) answers.set(question.key, readAnswer(question.key));
                    let answer = answers.get(question.key);
                    if (answer === undefined && question.type === 'fill') {
                        records ??= savedAnswerRecords();
                        textAnswers ??= indexTextAnswers(records);
                        const signature = unnumberedTextKey(question.key);
                        if (!questions.some(other => other !== question && other.type === 'fill' &&
                            unnumberedTextKey(other.key) === signature)) {
                            answer = textAnswers.get(signature);
                        }
                    }
                    if (answer === undefined || hasCurrentAnswer(question)) continue;
                    next = { question, answer };
                    break;
                }
                if (!next) {
                    const remaining = settleUntil - performance.now();
                    if (remaining <= 0) break;
                    await wait(Math.min(100, remaining));
                    continue;
                }
                const { question, answer } = next;
                attempted.add(question.key);
                activeQuestion = question.element;
                const failure = await applyAnswer(question, answer);
                settleUntil = performance.now() + QUESTION_SETTLE_TIME;
                if (!failure) {
                    filled++;
                } else if (!stopped) {
                    failed++;
                    console.warn('[问卷助手] 回填失败：%s', failure.reason, {
                        question: question.title,
                        visibleQuestionNumber: questions.indexOf(question) + 1,
                        type: question.type,
                        ...failure
                    });
                }
                activeQuestion = null;
            }
            if (!stopped && !filled && !failed) {
                setStatus(reportSkippedQuestions(savedAnswerRecords()));
            } else {
                const result = (stopped ? '已停止，' : '') + '已填写 ' + filled + ' 题' +
                    (failed ? '，' + failed + ' 题需检查' : '');
                setStatus(result, failed ? 'warning' : 'success');
                if (!stopped && filled) reportSkippedQuestions(records ?? savedAnswerRecords(), attempted);
            }
        } catch (error) {
            console.error('[问卷助手] 回填中断', {
                question: activeQuestion ? getTitle(activeQuestion) : undefined,
                type: activeQuestion ? getType(activeQuestion) : undefined,
                errorType: error instanceof Error ? error.name : typeof error
            });
            setStatus('填写中断，请检查当前问卷。', 'error');
        } finally {
            activeQuestion = null;
            running = false;
            panel.fill.disabled = false;
            if (panel.host.shadowRoot.activeElement === panel.stop) panel.fill.focus({ preventScroll: true });
            panel.stop.hidden = true;
        }
    }

    const panelCss = `
        :host {
            all: initial;
            position: fixed;
            inset-block-start: max(var(--edge), env(safe-area-inset-top));
            inset-inline-end: max(var(--edge), env(safe-area-inset-right));
            z-index: 99999;
            font: 13px/1.4 system-ui, "Microsoft YaHei", sans-serif;
            color: var(--ink);
            --edge: clamp(12px, 3vw, 20px);
            --surface: #fff;
            --ink: #172238;
            --muted: #495972;
            --border: #dce4f0;
            --toolbar-border: #409eff;
            --hover: #eef3fa;
            --primary: #1665bd;
            --primary-hover: #1056a5;
            --record-off: #65758d;
            --stop: #b42335;
            --stop-hover: #991b2b;
            --focus: #176ac6;
            --good: #147053;
            --warn: #8c4e06;
            --bad: #a22b38;
            --shadow: 0 8px 24px #152d511c, 0 2px 6px #152d5112;
        }

        *, *::before, *::after { box-sizing: border-box; }
        [hidden] { display: none !important; }
        button {
            appearance: none;
            display: inline-flex;
            align-items: center;
            justify-content: center;
            gap: 6px;
            min-block-size: 34px;
            padding: 0 10px;
            border: 0;
            border-radius: 6px;
            color: var(--muted);
            background: transparent;
            font: inherit;
            font-weight: 600;
            white-space: nowrap;
            cursor: pointer;
        }
        button:hover { background: var(--hover); color: var(--ink); }
        button:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
        button:disabled { cursor: default; }

        .bar, .backup-menu, .feedback[data-kind] {
            border: 1px solid var(--border);
            background: var(--surface);
            box-shadow: var(--shadow);
        }
        .bar {
            display: flex;
            flex-wrap: wrap;
            justify-content: flex-end;
            align-items: center;
            gap: 4px;
            padding: 4px;
            border: 2px solid var(--toolbar-border);
            border-radius: 9px;
            max-inline-size: calc(100vw - 2 * var(--edge));
        }
        .fill {
            padding-inline: 13px;
            color: #fff;
            background: var(--primary);
        }
        .fill:not(:disabled):hover { color: #fff; background: var(--primary-hover); }
        .fill:disabled { color: var(--muted); background: var(--hover); }
        .stop { color: #fff; background: var(--stop); }
        .stop:hover { color: #fff; background: var(--stop-hover); }
        .record { padding-inline: 7px; }
        .record-track {
            position: relative;
            inline-size: 24px;
            block-size: 14px;
            border-radius: 7px;
            background: var(--record-off);
        }
        .record-track::after {
            content: "";
            position: absolute;
            inset-block-start: 2px;
            inset-inline-start: 2px;
            inline-size: 10px;
            block-size: 10px;
            border-radius: 50%;
            background: #fff;
        }
        .record[aria-checked="true"] .record-track { background: var(--primary); }
        .record[aria-checked="true"] .record-track::after { inset-inline-start: 12px; }
        .backup::after {
            content: "";
            inline-size: 6px;
            block-size: 6px;
            border: solid currentColor;
            border-width: 0 1.5px 1.5px 0;
            transform: translateY(-1px) rotate(45deg);
        }
        .backup[aria-expanded="true"] { color: var(--ink); background: var(--hover); }
        .backup[aria-expanded="true"]::after { transform: translateY(2px) rotate(225deg); }

        .below {
            position: absolute;
            inset-block-start: calc(100% + 8px);
            inset-inline-end: 0;
            display: grid;
            justify-items: end;
            gap: 8px;
            inline-size: max-content;
            max-inline-size: min(280px, calc(100vw - 2 * var(--edge)));
            pointer-events: none;
        }
        .backup-menu {
            display: grid;
            min-inline-size: 108px;
            padding: 4px;
            border-radius: 10px;
            pointer-events: auto;
        }
        .backup-menu button { justify-content: flex-start; }
        .feedback[data-kind] {
            display: flex;
            align-items: flex-start;
            gap: 8px;
            max-inline-size: 100%;
            padding: 9px 10px;
            border-radius: 11px;
        }
        .feedback[data-kind]::before {
            content: "";
            flex: 0 0 7px;
            block-size: 7px;
            margin-block-start: 6px;
            border-radius: 50%;
            background: var(--indicator, var(--focus));
        }
        .feedback[data-kind="success"], .feedback[data-kind="quiet"] { --indicator: var(--good); }
        .feedback[data-kind="warning"] { --indicator: var(--warn); }
        .feedback[data-kind="error"] { --indicator: var(--bad); }
        .feedback[data-kind="progress"]::before {
            flex-basis: 10px;
            block-size: 10px;
            margin-block-start: 4px;
            border: 1.5px solid var(--focus);
            border-inline-end-color: transparent;
            background: transparent;
            animation: spin .8s linear infinite;
        }
        .message { min-inline-size: 0; overflow-wrap: anywhere; white-space: pre-line; }
        .dismiss {
            min-block-size: 24px;
            inline-size: 24px;
            padding: 0;
            margin-block: -3px;
            margin-inline-end: -4px;
            font-size: 17px;
            font-weight: 400;
            pointer-events: auto;
        }
        @keyframes spin { to { transform: rotate(360deg); } }
        @media (prefers-reduced-motion: reduce) {
            .feedback[data-kind="progress"]::before { animation: none; }
        }
        @media (prefers-color-scheme: dark) {
            :host {
                --surface: #182235;
                --ink: #f0f4ff;
                --muted: #c2cde2;
                --border: #34445d;
                --toolbar-border: #4d90da;
                --hover: #26354d;
                --primary: #1f63b6;
                --primary-hover: #2157a2;
                --record-off: #687b97;
                --focus: #9ab3ff;
                --good: #73d3b0;
                --warn: #f7be73;
                --bad: #ffa0a9;
                --shadow: 0 8px 24px #02061766, 0 2px 6px #02061744;
            }
        }
    `;

    function mountPanel() {
        if (panel?.host.isConnected || !document.body || !document.querySelector(QUESTION) ||
            !document.querySelector(QUESTION + ' :is(.original_subject, .el-form-item__label, legend)')) return;
        const host = document.createElement('div');
        host.id = 'auto-fill-panel';
        const root = host.attachShadow({ mode: 'open' });
        if ('adoptedStyleSheets' in root && typeof CSSStyleSheet.prototype.replaceSync === 'function') {
            const style = new CSSStyleSheet();
            style.replaceSync(panelCss);
            root.adoptedStyleSheets = [style];
        } else {
            const style = document.createElement('style');
            style.textContent = panelCss;
            root.append(style);
        }

        const bar = document.createElement('div');
        bar.className = 'bar';
        bar.setAttribute('role', 'group');
        bar.setAttribute('aria-label', '问卷助手');
        const below = document.createElement('div');
        below.className = 'below';

        function makeButton(text, className, onClick) {
            const button = document.createElement('button');
            button.type = 'button';
            button.textContent = text;
            button.className = className;
            button.addEventListener('click', onClick);
            return button;
        }

        const fillButton = makeButton('开始填写', 'fill', fill);
        const stopButton = makeButton('停止', 'stop', () => { stopped = true; });
        stopButton.hidden = !running;
        fillButton.disabled = running;

        const recordButton = makeButton('记录', 'record', event => {
            if (!event.isTrusted) return;
            try {
                const enabled = !isRecording();
                GM_setValue(recordingKey, enabled);
                updateRecordingState(enabled);
            } catch {
                setStatus('无法修改记录设置，请检查油猴存储。', 'error');
            }
        });
        recordButton.setAttribute('role', 'switch');
        recordButton.setAttribute('aria-label', '记录答案');
        recordButton.setAttribute('aria-checked', String(isRecording()));
        const recordTrack = document.createElement('span');
        recordTrack.className = 'record-track';
        recordTrack.setAttribute('aria-hidden', 'true');
        recordButton.prepend(recordTrack);

        const feedback = document.createElement('div');
        feedback.className = 'feedback';
        const status = document.createElement('span');
        status.className = 'message';
        status.setAttribute('role', 'status');
        const dismiss = makeButton('×', 'dismiss', () => {
            (fillButton.disabled ? stopButton : fillButton).focus({ preventScroll: true });
            clearStatus(mounted);
        });
        dismiss.setAttribute('aria-label', '关闭提醒');
        dismiss.hidden = true;
        feedback.append(status, dismiss);

        const backupMenu = document.createElement('div');
        backupMenu.className = 'backup-menu';
        backupMenu.id = 'question-backup-menu';
        backupMenu.hidden = true;
        const backupButton = makeButton('备份', 'backup', () => toggleBackup(backupMenu.hidden));
        backupButton.setAttribute('aria-expanded', 'false');
        backupButton.setAttribute('aria-controls', backupMenu.id);

        function toggleBackup(open, restoreFocus = false) {
            backupMenu.hidden = !open;
            backupButton.setAttribute('aria-expanded', String(open));
            if (restoreFocus) backupButton.focus({ preventScroll: true });
        }
        function runBackupAction(action) {
            toggleBackup(false, true);
            flushEdits();
            action(setStatus);
        }

        backupMenu.append(
            makeButton('导出', '', () => runBackupAction(exportAnswerBackup)),
            makeButton('导入', '', () => runBackupAction(chooseAnswerBackup))
        );
        root.addEventListener('keydown', event => {
            if (event.key === 'Escape' && !backupMenu.hidden) {
                event.stopPropagation();
                toggleBackup(false, true);
            }
        });
        bar.append(fillButton, stopButton, recordButton, backupButton);
        below.append(backupMenu, feedback);
        root.append(bar, below);
        const mounted = {
            host, fill: fillButton, stop: stopButton, record: recordButton, status, feedback, dismiss, toggleBackup
        };
        document.body.append(host);
        panel = mounted;
        scheduleAutomaticBackup();
    }

    function stopForManualEdit(event) {
        if (event.type === 'pointerdown' && panel && !event.composedPath().includes(panel.host)) {
            panel.toggleBackup(false);
        }
        if (running && event.isTrusted && event.target instanceof Element && event.target.closest(QUESTION)) {
            stopped = true;
        }
    }

    // Answer storage and file backup are initialized before questionnaire events.
    const answerKeyPrefix = 'survey-answer:';
    const recordingKey = 'survey-recording-enabled';
    const answerBackupFormat = 'survey-answer-backup';
    const automaticBackupKey = 'survey-automatic-backup';
    const lastAutomaticBackupKey = 'survey-last-automatic-backup';
    const lastManualBackupKey = 'survey-last-manual-backup';
    const lastChangeKey = 'survey-last-change';
    const backedUpChangeKey = 'survey-backed-up-change';
    const automaticBackupInterval = 60_000;
    let automaticBackupTimer;
    let automaticBackupRunning = false;
    let lastBackupAttempt = 0;

    function isRecording() {
        return GM_getValue(recordingKey, false) === true;
    }

    function updateRecordingState(enabled) {
        if (panel?.host.isConnected) panel.record.setAttribute('aria-checked', String(enabled));
        if (enabled) return;
        for (const { timer } of pending.values()) clearTimeout(timer);
        pending.clear();
        if (panel?.status.textContent === '已记录') clearStatus(panel);
    }

    function isStoredAnswerValid(key, record) {
        return record !== null && typeof record === 'object' &&
            Number.isSafeInteger(record.updatedAt) && record.updatedAt > 0 &&
            isAnswerValid(key, record.answer);
    }

    function isReusableRecord(key, record) {
        return isStoredAnswerValid(key, record) && populated(record.answer);
    }

    function readAnswer(key) {
        const record = GM_getValue(answerKeyPrefix + key, null);
        return isReusableRecord(key, record) ? record.answer : undefined;
    }

    function saveAnswer(key, answer) {
        if (!isRecording() || !isAnswerValid(key, answer) || !populated(answer)) return;
        const storageKey = answerKeyPrefix + key;
        const previous = GM_getValue(storageKey, null);
        if (isStoredAnswerValid(key, previous) && JSON.stringify(previous.answer) === JSON.stringify(answer)) return;
        GM_setValue(storageKey, { answer, updatedAt: Date.now() });
        markAnswerChanges();
        return true;
    }

    function markAnswerChanges() {
        GM_setValue(lastChangeKey, Math.max(Date.now(), GM_getValue(lastChangeKey, 0) + 1));
        scheduleAutomaticBackup();
    }

    function isSiteOrigin(site) {
        if (typeof site !== 'string') return false;
        try {
            const url = new URL(site);
            return ['https:', 'http:'].includes(url.protocol) && url.origin === site;
        } catch {
            return false;
        }
    }

    function savedAnswerRecords() {
        const records = [];

        for (const storageKey of GM_listValues()) {
            if (!storageKey.startsWith(answerKeyPrefix)) continue;
            const key = storageKey.slice(answerKeyPrefix.length);
            const record = GM_getValue(storageKey, null);
            if (isReusableRecord(key, record)) {
                records.push({ key, answer: record.answer, updatedAt: record.updatedAt });
            }
        }

        return records;
    }

    function createAnswerBackup() {
        const records = savedAnswerRecords();
        const date = new Date();
        const backup = { format: answerBackupFormat, version: 1, exportedAt: date.toISOString(), records };
        const filename = `survey-answers-${backup.exportedAt.replace(/[:.]/g, '-')}.json`;
        return {
            filename,
            count: records.length,
            blob: new Blob([JSON.stringify(backup, null, 2)], { type: 'application/json' })
        };
    }

    function exportAnswerBackup(setStatus) {
        try {
            const backup = createAnswerBackup();
            if (!backup.count) {
                setStatus('暂无可备份的答案。', 'notice');
                return;
            }

            const url = URL.createObjectURL(backup.blob);
            const link = document.createElement('a');
            link.href = url;
            link.download = backup.filename;
            link.click();
            setTimeout(() => URL.revokeObjectURL(url), 30_000);

            GM_setValue(lastManualBackupKey, Date.now());
            setStatus(`已请求下载 ${backup.count} 条记录，请检查下载列表。`);
        } catch {
            setStatus('导出失败，请重试。', 'error');
        }
    }

    async function importAnswerBackup(file, setStatus) {
        let records;
        let ignored;
        try {
            const backup = JSON.parse(await file.text());
            if (backup?.format !== answerBackupFormat || backup.version !== 1 || !Array.isArray(backup.records)) {
                throw new Error();
            }
            const byKey = new Map();
            for (const record of backup.records) {
                if (!isStoredAnswerValid(record?.key, record)) throw new Error();
                if (!populated(record.answer)) continue;
                const previous = byKey.get(record.key);
                if (!previous || record.updatedAt > previous.updatedAt) byKey.set(record.key, record);
            }
            records = [...byKey.values()];
            ignored = backup.records.length - records.length;
        } catch {
            setStatus('备份文件无效，请选择脚本导出的 JSON。', 'error');
            return;
        }

        let imported = 0;
        try {
            for (const record of records) {
                const storageKey = answerKeyPrefix + record.key;
                const current = GM_getValue(storageKey, null);
                if (isReusableRecord(record.key, current) && current.updatedAt >= record.updatedAt) continue;
                GM_setValue(storageKey, { answer: record.answer, updatedAt: record.updatedAt });
                imported++;
            }
        } catch {
            if (imported) markAnswerChanges();
            setStatus(`导入中断，已保存 ${imported} 条。请重新导入同一文件。`, 'warning');
            return;
        }

        if (imported) markAnswerChanges();
        const skipped = ignored ? ` 跳过 ${ignored} 条空白或重复记录。` : '';
        setStatus(`已导入 ${imported} 条，保留本地 ${records.length - imported} 条。${skipped}`, 'success');
    }

    function chooseAnswerBackup(setStatus) {
        const input = document.createElement('input');
        input.type = 'file';
        input.accept = '.json,application/json';
        input.addEventListener('change', () => {
            const [file] = input.files;
            if (file) void importAnswerBackup(file, setStatus);
        }, { once: true });

        try {
            if (typeof input.showPicker === 'function') {
                input.showPicker();
            } else {
                input.click();
            }
        } catch {
            setStatus('文件选择器未打开，请在问卷面板点「导入」。', 'warning');
        }
    }

    function supportsAutomaticBackup() {
        return typeof GM_download === 'function' &&
            typeof GM_info !== 'undefined' && GM_info.downloadMode === 'browser';
    }

    function scheduleAutomaticBackup() {
        if (!GM_getValue(automaticBackupKey, false) ||
            GM_getValue(lastChangeKey, 0) <= GM_getValue(backedUpChangeKey, 0)) return;
        if (automaticBackupTimer || automaticBackupRunning) return;
        const lastCompleted = GM_getValue(lastAutomaticBackupKey, 0);
        const delay = Math.max(2500, Math.max(lastCompleted, lastBackupAttempt) + automaticBackupInterval - Date.now());
        automaticBackupTimer = setTimeout(runAutomaticBackup, delay);
    }

    function runAutomaticBackup() {
        automaticBackupTimer = undefined;
        if (!GM_getValue(automaticBackupKey, false)) return;
        const change = GM_getValue(lastChangeKey, 0);
        if (change <= GM_getValue(backedUpChangeKey, 0)) return;
        if (GM_getValue(lastAutomaticBackupKey, 0) + automaticBackupInterval > Date.now()) {
            scheduleAutomaticBackup();
            return;
        }

        lastBackupAttempt = Date.now();
        if (!supportsAutomaticBackup()) {
            setStatus('请开启油猴的浏览器下载模式，或手动导出。', 'warning');
            return;
        }

        const finish = (saved) => {
            automaticBackupRunning = false;
            if (saved) {
                GM_setValue(lastAutomaticBackupKey, Date.now());
                GM_setValue(backedUpChangeKey, Math.max(change, GM_getValue(backedUpChangeKey, 0)));
                setStatus('自动备份已下载', 'quiet', 3500);
                scheduleAutomaticBackup();
            } else {
                setStatus('自动备份失败。请检查下载权限和 JSON 白名单，或手动导出。', 'warning');
                if (GM_getValue(lastChangeKey, 0) > change) scheduleAutomaticBackup();
            }
        };

        try {
            const backup = createAnswerBackup();
            if (!backup.count) return;
            automaticBackupRunning = true;
            GM_download({
                url: backup.blob,
                name: backup.filename,
                saveAs: false,
                conflictAction: 'uniquify',
                onload: () => finish(true),
                onerror: () => finish(false),
                ontimeout: () => finish(false)
            });
        } catch {
            finish(false);
        }
    }

    function registerBackupMenus() {
        const menuStatus = (message, kind) => {
            if (!setStatus(message, kind)) window.alert(message);
        };
        GM_registerMenuCommand('导出答案 JSON', () => {
            flushEdits();
            exportAnswerBackup(menuStatus);
        });
        GM_registerMenuCommand('导入答案 JSON', () => {
            flushEdits();
            chooseAnswerBackup(menuStatus);
        });
        GM_registerMenuCommand('切换自动文件备份', () => {
            const enabled = GM_getValue(automaticBackupKey, false);
            if (!enabled && !supportsAutomaticBackup()) {
                menuStatus('请开启油猴的浏览器下载模式，或手动导出。', 'warning');
                return;
            }
            GM_setValue(automaticBackupKey, !enabled);
            if (enabled) {
                clearTimeout(automaticBackupTimer);
                automaticBackupTimer = undefined;
                menuStatus('已关闭自动备份', 'success');
            } else {
                scheduleAutomaticBackup();
                menuStatus('已开启自动备份', 'success');
            }
        });
        GM_registerMenuCommand('查看答案备份状态', () => {
            const automatic = GM_getValue(automaticBackupKey, false) ? '开启' : '关闭';
            const lastAutomatic = GM_getValue(lastAutomaticBackupKey, 0);
            const lastManual = GM_getValue(lastManualBackupKey, 0);
            const displayTime = (time) => time ? new Date(time).toLocaleString() : '无';
            menuStatus(`自动备份：${automatic}\n最近自动下载：${displayTime(lastAutomatic)}\n最近手动导出请求：${displayTime(lastManual)}`);
        });
    }

    for (const type of ['input', 'change', 'click']) {
        document.addEventListener(type, record, true);
    }
    document.addEventListener('click', recordSelectClick, true);
    for (const type of ['pointerdown', 'keydown']) {
        document.addEventListener(type, stopForManualEdit, true);
    }
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'hidden') flushEdits();
    });
    document.addEventListener('focusout', event => {
        if (panel && event.relatedTarget === panel.host) return;
        if (event.target instanceof Element) persistEdit(event.target.closest(QUESTION));
    }, true);
    window.addEventListener('pagehide', flushEdits);
    mountPanel();
    if (typeof GM_addValueChangeListener === 'function') {
        GM_addValueChangeListener(recordingKey, (_key, _oldValue, value, remote) => {
            if (remote) updateRecordingState(value === true);
        });
    }
    new MutationObserver(mountPanel).observe(document.documentElement, { childList: true, subtree: true });
    if (window.top === window) registerBackupMenus();
})();

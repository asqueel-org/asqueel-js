import {readFileSync} from 'node:fs';
import {currentCorpus, expectedPlan, templateValues} from '../test/native-plan.js';

const reference = JSON.parse(readFileSync(0, 'utf8'));
for (const name of ['macros', 'subqueries']) reference[name] = currentCorpus(reference[name]);
for (const name of ['callbacks', 'reads'])
    for (const c of reference[name].cases) c.compiled = expectedPlan(c);
for (const c of reference.macros.errors) if (templateValues.has(c.name)) c.rejected = false;
process.stdout.write(JSON.stringify(reference));

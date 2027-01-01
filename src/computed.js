// Only explicitly registered host functions are callable from a portable model.
export async function finishRows(db, table, rows, plan) {
    if (!plan && !db.runtime.hooks) return rows;
    const key = db.resolveTable(table,false).key;
    const context = {db,table:db.table(key)};
    if (plan) {
        const methods = db.runtime.computed?.[key] ?? {};
        const steps = plan.steps.map(step => {
            if (!Object.hasOwn(methods,step.method) || typeof methods[step.method] !== 'function')
                throw new Error('Missing computedColumn method '+key+'.'+step.method);
            return [step,methods[step.method]];
        });
        for (const row of rows) {
            for (const [{field,outputs},method] of steps) {
                const value = await method.call(context,row,{field});
                row[field]=value;
                for (const alias of outputs) row[alias]=value;
            }
            for (const field of plan.hidden) delete row[field];
            for (const {field,outputs} of plan.steps) if (!outputs.includes(field)) delete row[field];
        }
    }
    if (rows.length) await db.runtime.hooks?.[key]?.onFetch?.call(context,rows);
    return rows;
}

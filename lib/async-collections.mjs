// Preserve original synchronous iteration order, including mutation/audit order.
export async function mapAsync(values, callback) {
  const result = [];
  for (let index=0; index<values.length; index++) result.push(await callback(values[index], index, values));
  return result;
}
export async function forEachAsync(values, callback) {
  for (let index=0; index<values.length; index++) await callback(values[index], index, values);
}
export async function filterAsync(values, callback) {
  const result=[];
  for(let index=0;index<values.length;index++)if(await callback(values[index],index,values))result.push(values[index]);
  return result;
}
export async function someAsync(values, callback) {
  for(let index=0;index<values.length;index++)if(await callback(values[index],index,values))return true;
  return false;
}
export async function findAsync(values, callback) {
  for(let index=0;index<values.length;index++)if(await callback(values[index],index,values))return values[index];
}

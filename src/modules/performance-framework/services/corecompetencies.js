const definitions = [
  ['Teamwork', 'Collaborates with colleagues to achieve shared goals.'],
  ['Communication', 'Shares information clearly and listens actively.'],
  ['Accountability', 'Takes ownership of commitments and outcomes.'],
  ['Problem Solving', 'Identifies problems and evaluates practical solutions.'],
];

function createCoreCompetencies() {
  return definitions.map(([name, description]) => ({
    name, description, category: 'behavioral', status: 'active', weight: 25, core: true,
  }));
}

module.exports = { createCoreCompetencies };

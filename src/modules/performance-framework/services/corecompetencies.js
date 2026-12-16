const definitions = [
  ['Accountability & Ownership', 'Takes responsibility for commitments, decisions, and outcomes.'],
  ['Results Orientation', 'Focuses on agreed goals and follows through to deliver results.'],
  ['Collaboration & Teamwork', 'Works with colleagues and contributes to shared goals.'],
  ['Communication Skills', 'Communicates clearly, listens actively, and shares relevant information.'],
  ['Problem Solving Skills', 'Identifies problems, evaluates options, and implements practical solutions.'],
  ['Quality Mindset', 'Checks work for accuracy, meets standards, and improves quality.'],
  ['Adaptability & Learning Agility', 'Adjusts to change and applies feedback and new learning.'],
  ['Innovation & Initiative', 'Takes initiative and proposes better ways of working.'],
  ['Integrity & Professionalism', 'Acts ethically, shows respect, and follows professional standards.'],
  ['Time & Priority Management', 'Plans work, prioritizes effectively, and meets deadlines.'],
];

function createCoreCompetencies() {
  return definitions.map(([name, description]) => ({
    name, description, category: 'behavioral', status: 'active', weight: 100 / definitions.length, core: true,
  }));
}

module.exports = { createCoreCompetencies };

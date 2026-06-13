module.exports = {
    testEnvironment: 'jsdom',
    transform: {
        '^.+\\.js$': 'babel-jest'
    },
    transformIgnorePatterns: [],
    moduleFileExtensions: ['js'],
    testMatch: ['**/tests/**/*.test.js']
};

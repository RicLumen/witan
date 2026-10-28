export class AuthError extends Error {
    code;
    constructor(code, message) {
        super(message ?? code);
        this.name = 'AuthError';
        this.code = code;
    }
}
